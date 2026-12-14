"""Read a MAT or UAV-M100-Hovering recording and serve plots over JSON lines."""
import base64
import json
import math
import sys
from functools import lru_cache
from pathlib import Path

import h5py
import numpy as np
from scipy import fft
from scipy.io import loadmat


def vector(array, label):
    values = np.asarray(array).squeeze()
    if values.ndim != 1 or values.dtype.kind not in "iuf":
        raise ValueError(f"{label} 需要是一维实数向量（行向量或列向量）。")
    if not np.isfinite(values).all():
        raise ValueError(f"{label} 包含 NaN 或无穷值。")
    return values


def read_mat(path):
    def channels(mapping):
        names = {name.lower(): name for name in mapping}
        if "i" in names and "q" in names:
            return vector(mapping[names["i"]], "I"), vector(mapping[names["q"]], "Q")
        if "iq" in names:
            iq = np.asarray(mapping[names["iq"]])
            if iq.dtype.kind == "c":
                return vector(iq.real, "I"), vector(iq.imag, "Q")
            if {"real", "imag"}.issubset(iq.dtype.names or ()):
                return vector(iq["real"], "I"), vector(iq["imag"], "Q")
        raise ValueError("文件需要包含 I 和 Q 两个实数向量，或一个名为 IQ 的复数向量。")

    if h5py.is_hdf5(path):
        with h5py.File(path, "r") as mat:
            i, q = channels(mat)
    else:
        i, q = channels(loadmat(path, variable_names=["I", "Q", "i", "q", "IQ", "iq", "Iq", "iQ"]))
    if i.size != q.size or i.size < 2:
        raise ValueError("I、Q 的长度须相同，且每通道至少有 2 个采样点。")
    return i, q


def bin_metadata(path, samples):
    """The M100 release uses one SigMF JSON file per transmission."""
    sidecar = path.with_suffix(".json")
    try:
        meta = json.loads(sidecar.read_text(encoding="utf-8-sig"))
    except FileNotFoundError as exc:
        raise ValueError(f"同一目录中缺少 {sidecar.name}，无法打开 {path.name}。") from exc
    except (ValueError, OSError) as exc:
        raise ValueError(f"无法读取 {sidecar.name} 的元数据：{exc}") from exc

    def section(name):
        # The dataset uses objects, while other SigMF writers use arrays.
        value = meta.get(name, {}) if isinstance(meta, dict) else None
        if name != "global" and isinstance(value, list):
            value = value[0] if value else {}
        if not isinstance(value, dict):
            raise ValueError(f"{sidecar.name} 中的 {name} 格式无效。")
        return value

    info = section("global")
    capture = section("captures")
    datatype = info.get("core:datatype", "cf16_le")
    if datatype != "cf16_le":
        raise ValueError(f"{sidecar.name} 指定了 {datatype}，仅支持 cf16_le 交织 I/Q。")
    count = section("annotations").get("core:sample_count")
    if count is not None and count != samples:
        raise ValueError(f"{sidecar.name} 标注了 {count} 对 I/Q，BIN 实际包含 {samples} 对。")
    rate = info.get("core:sample_rate", 10_000_000)
    center = capture.get("core:center_frequency", capture.get("core:frequency"))
    if type(rate) not in (int, float) or not math.isfinite(rate) or rate <= 0:
        raise ValueError(f"{sidecar.name} 中的采样率必须是正数（Hz）。")
    if center is not None and (type(center) not in (int, float) or not math.isfinite(center) or center < 0):
        raise ValueError(f"{sidecar.name} 中的中心频率必须是非负数（Hz）。")
    return {"format": datatype, "sampleRateHz": rate, "centerFrequencyHz": center,
            "defaultSampleRate": "core:sample_rate" not in info}


def read_recording(path):
    path = Path(path)
    if path.suffix.lower() == ".mat":
        i, q = read_mat(path)
        return i, q, {"format": "MAT", "sampleRateHz": 80_000_000, "centerFrequencyHz": 2_440_000_000}
    if path.suffix.lower() != ".bin":
        raise ValueError("请选择 I/Q MAT 文件或 UAV-M100-Hovering BIN 文件。")

    size = path.stat().st_size
    metadata = bin_metadata(path, size // 4)
    if size % 4 or size < 8:
        raise ValueError("BIN 文件应包含至少 2 对 I/Q，每对 4 字节（小端 float16 交织）。")
    # Promote before any arithmetic. M100 amplitudes can exceed 30000.
    pairs = np.fromfile(path, dtype="<f2").reshape(-1, 2).astype(np.float32)
    return vector(pairs[:, 0], "I"), vector(pairs[:, 1], "Q"), metadata


def read_iq(path):
    return read_recording(path)[:2]


def amplitude_stats(i, q):
    """Whole-record complex RMS and peak. Bound temporary memory on large MAT files."""
    total = peak = 0.0
    chunk = 262_144
    for start in range(0, len(i), chunk):
        end = start + chunk
        power = np.square(i[start:end], dtype=np.float64)
        power += np.square(q[start:end], dtype=np.float64)
        total += float(power.sum())
        peak = max(peak, float(power.max()))
    return {"rms": math.sqrt(total / len(i)), "peak": math.sqrt(peak)}


def integer(value, label, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{label} 应为 {low} 到 {high} 之间的整数。")
    return value


def trace(i, q, start, stop, block, mode):
    """Smooth in file-aligned blocks, then preserve extrema for the overview."""
    first = start // block * block
    last = min(len(i), ((stop - 1) // block + 1) * block)
    if mode == "iq":
        values = [i[first:last], q[first:last]]
    elif mode == "rms":
        values = [np.square(i[first:last], dtype=np.float64) + np.square(q[first:last], dtype=np.float64)]
    else:
        values = [np.hypot(i[first:last].astype(np.float64), q[first:last])]

    n = last - first
    if block > 1:
        edges = np.arange(0, n, block)
        counts = np.minimum(block, n - edges)
        values = [np.add.reduceat(v, edges, dtype=np.float64) / counts for v in values]
    if mode == "rms":
        values[0] = np.sqrt(values[0])

    stride = math.ceil(len(values[0]) / 1800)
    idx = np.arange(0, len(values[0]), stride)
    range_bars = stride > 1 and mode == "iq"
    if stride > 1 and not range_bars:
        # Keep the envelope's endpoints and extrema in their original time order.
        envelope = values[0]
        points = []
        for begin in idx:
            group = envelope[begin:begin + stride]
            points.extend((begin, begin + group.argmin(), begin + group.argmax(), begin + len(group) - 1))
        idx = np.unique(points)
    left = first + idx * block
    right = np.minimum(left + (stride if range_bars else 1) * block, last)
    times = (left + right - 1) / 2
    series = []
    for v in values:
        if range_bars:
            series.append({"min": np.minimum.reduceat(v, idx).tolist(),
                           "max": np.maximum.reduceat(v, idx).tolist()})
        else:
            series.append({"values": v[idx].tolist()})
    return {"time": times.tolist(), "left": int(left[0]), "right": int(right[-1]),
            "stride": stride, "series": series}


def spectrum(i, q, start, stop, nfft, window_length, hop, window_type="hamming",
             spectrum_mode="db", divisor=1):
    """Pool linear powers or log magnitudes in bounded batches, keeping the two bands separate."""
    if window_type == "hamming":
        window = np.hamming(window_length)
    elif window_type == "hann":
        if window_length < 3:
            raise ValueError("对称 Hann 窗至少需要 3 个采样点。")
        window = np.hanning(window_length)
    else:
        raise ValueError("未知的 STFT 窗函数。")
    if spectrum_mode not in ("db", "ln"):
        raise ValueError("未知的时频图表示方式。")

    frame_count = 1 + (len(i) - window_length) // hop
    # Frame centers use the same convention as scipy.signal.spectrogram.
    cell_origin = (window_length - hop) / 2
    first = max(0, math.floor((start - cell_origin) / hop))
    end = min(frame_count, math.ceil((stop - cell_origin) / hop))
    frames = end - first
    if frames <= 0:
        return None
    if nfft * frames > 256_000_000:
        raise ValueError("该时间范围的 STFT 计算量过大，请增大步长、减小 NFFT 或缩小时间范围。")

    time_group = math.ceil(frames / 768)
    freq_group = math.ceil(nfft / 512)
    # In native FFT order DC and the nonnegative bins come first. Keep the
    # boundary exact even when a display row groups several FFT bins.
    split = (nfft + 1) // 2
    positive_starts = np.arange(0, split, freq_group)
    negative_starts = np.arange(split, nfft, freq_group)
    row_starts = np.concatenate((positive_starts, negative_starts))
    col_starts = np.arange(0, frames, time_group)
    summed = np.zeros((len(col_starts), len(row_starts)))
    summed_by_bin = np.zeros(nfft) if spectrum_mode == "db" else None
    batch_size = max(1, 524_288 // nfft)

    for offset in range(0, frames, batch_size):
        length = min(batch_size, frames - offset)
        left = (first + offset) * hop
        right = left + (length - 1) * hop + window_length
        samples = i[left:right].astype(np.float64) + 1j * q[left:right]
        blocks = np.lib.stride_tricks.sliding_window_view(samples, window_length)[::hop]
        values = np.abs(fft.fft(blocks * window, n=nfft, axis=1))
        if spectrum_mode == "db":
            np.square(values, out=values)
            summed_by_bin += values.sum(axis=0)
        else:
            # Take ln at full resolution, before any display downsampling.
            values /= divisor
            np.maximum(values, 1e-12, out=values)
            np.log(values, out=values)
        bands = np.add.reduceat(values, row_starts, axis=1)
        columns = (offset + np.arange(length)) // time_group
        splits = np.r_[0, np.flatnonzero(np.diff(columns)) + 1]
        summed[columns[splits]] += np.add.reduceat(bands, splits, axis=0)

    summed /= np.minimum(time_group, frames - col_starts)[:, None]
    summed /= np.diff(row_starts, append=nfft)
    if spectrum_mode == "db":
        # The I/Q divisor and PSD density factor cancel in this ratio.
        reference = summed_by_bin.max() / frames
        if reference > 0:
            summed /= reference
        summed = 10 * np.log10(np.maximum(summed, 1e-20))
    grid = np.ascontiguousarray(summed.T, dtype="<f4")
    cmin, cmax = np.percentile(grid, [2, 99.8])
    padding = 1 if spectrum_mode == "db" else math.log(10) / 20
    if cmax - cmin < padding:
        cmin, cmax = cmin - padding, cmax + padding
    dc_edge = -.5 / nfft
    split_edge = (split - .5) / nfft
    return {
        "rows": len(row_starts), "cols": len(col_starts), "frames": frames,
        "firstTime": cell_origin + first * hop, "endTime": cell_origin + end * hop,
        "timeStep": time_group * hop,
        "positive": {"row": 0, "rows": len(positive_starts), "low": dc_edge, "high": split_edge},
        "negative": {"row": len(positive_starts), "rows": len(negative_starts),
                     "low": split_edge - 1, "high": dc_edge},
        "freqStep": freq_group / nfft, "autoMin": float(cmin), "autoMax": float(cmax),
        "fullMin": float(grid.min()), "fullMax": float(grid.max()),
        "mode": spectrum_mode, spectrum_mode: base64.b64encode(grid.tobytes()).decode("ascii"),
    }


class Recording:
    def __init__(self, path):
        self.i, self.q, self.metadata = read_recording(path)
        # Keep only the active view of each plot. Editing RMS does not repeat FFTs.
        self.wave = lru_cache(1)(lambda a, b: trace(self.i, self.q, a, b, 1, "iq"))
        self.envelope = lru_cache(1)(lambda a, b, n, mode: trace(self.i, self.q, a, b, n, mode))
        self.stft = lru_cache(1)(lambda *args: spectrum(self.i, self.q, *args))

    def render(self, request):
        n = self.i.size
        start = integer(request["start"], "起始点", 0, n - 1)
        stop = integer(request["stop"], "结束点", start + 1, n)
        env = integer(request["envBlock"], "包络平滑点数", 1, n)
        mode = request["envMode"]
        if mode not in ("rms", "mean"):
            raise ValueError("未知的包络模式。")
        nfft = integer(request["nfft"], "NFFT", 2, 65536)
        length = integer(request["windowLength"], "窗长", 2, min(n, nfft))
        hop = integer(request["hopLength"], "步长", 1, length)
        window_type = request.get("windowType", "hamming")
        spectrum_mode = request.get("spectrumMode", "db")
        fixed = self.metadata["format"] == "cf16_le" and request.get("normalization") == "fixed"
        divisor = 32768 if spectrum_mode == "ln" and fixed else 1
        spec = self.stft(start, stop, nfft, length, hop, window_type, spectrum_mode, divisor)
        return {"wave": self.wave(start, stop), "env": self.envelope(start, stop, env, mode),
                "stft": spec}


def send(message):
    print(json.dumps(message, separators=(",", ":"), allow_nan=False), flush=True)


def main():
    try:
        recording = Recording(sys.argv[1])
        send({"type": "ready", "samples": len(recording.i), **recording.metadata,
              "amplitude": amplitude_stats(recording.i, recording.q)})
    except Exception as exc:
        send({"type": "fatal", "message": str(exc)})
        return 1
    for line in sys.stdin:
        request = {}
        try:
            request = json.loads(line)
            result = recording.render(request)
            send({"type": "result", "id": request["id"], **result})
        except Exception as exc:
            send({"type": "error", "id": request.get("id"), "message": str(exc)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
