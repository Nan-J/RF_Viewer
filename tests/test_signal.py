"""Regression checks for I/Q recordings, complex spectra and time alignment."""
import base64
import json
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
import sys

import h5py
import numpy as np
from scipy import signal
from scipy.io import savemat

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from worker import Recording, amplitude_stats, read_iq, spectrum, trace


class SignalTests(unittest.TestCase):
    def test_whole_record_complex_amplitudes(self):
        i = np.zeros(262145, dtype=np.int16)
        q = np.zeros_like(i)
        self.assertEqual(amplitude_stats(i, q), {"rms": 0, "peak": 0})
        i[0], q[0] = 300, 400
        i[-1], q[-1] = -32768, -32768
        stats = amplitude_stats(i, q)
        self.assertAlmostEqual(stats["peak"], np.sqrt(2) * 32768)
        self.assertAlmostEqual(stats["rms"], np.sqrt((500**2 + 2 * 32768**2) / i.size))
        self.assertEqual(amplitude_stats(np.array([3., 0.]), np.array([4., 0.])),
                         {"rms": np.sqrt(12.5), "peak": 5.})

    def test_worker_reports_amplitude_once_and_keeps_raw_samples(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "iq.bin"
            path.with_suffix(".json").write_text('{"global":{"core:datatype":"cf16_le"}}')
            path.write_bytes(struct.pack("<8e", 0, 0, 3, 4, -3, -4, 0, 0))
            request = dict(id=1, start=1, stop=3, envBlock=1, envMode="mean",
                           nfft=2, windowLength=2, hopLength=1)
            worker = Path(__file__).resolve().parents[1] / "backend/worker.py"
            proc = subprocess.run([sys.executable, "-B", str(worker), str(path)],
                                  input=json.dumps(request) + "\n", capture_output=True,
                                  check=True, text=True, timeout=20)
            ready, result = map(json.loads, proc.stdout.splitlines())
            self.assertEqual(ready["amplitude"], {"rms": np.sqrt(12.5), "peak": 5.})
            self.assertEqual(result["wave"]["series"][0]["values"], [3., -3.])
            self.assertEqual(result["env"]["series"][0]["values"], [5., 5.])

    def test_mat_layouts(self):
        samples = np.array([1, 2, -3, 5], dtype=np.int16)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "iq.mat"
            savemat(path, {"i": samples[:, None], "q": -samples}, do_compression=True)
            i, q = read_iq(path)
            np.testing.assert_array_equal(i, samples)
            np.testing.assert_array_equal(q, -samples)
            self.assertEqual(Recording(path).metadata, {
                "format": "MAT", "sampleRateHz": 80_000_000, "centerFrequencyHz": 2_440_000_000})
            dtype = [("real", "f4"), ("imag", "f4")]
            with h5py.File(path, "w") as mat:
                mat["IQ"] = np.array(list(zip(samples, -samples)), dtype=dtype)[None, :]
            i, q = read_iq(path)
            np.testing.assert_array_equal(i, samples)
            np.testing.assert_array_equal(q, -samples)

    def test_m100_requires_same_directory_and_stem_before_rendering(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory) / "recordings"
            folder.mkdir()
            path = folder / "uav1_6ft_burst1_1.bin"
            path.write_bytes(struct.pack("<4e", 1, 2, 3, 4))
            sidecar = path.with_suffix(".json")
            meta = '{"global":{"core:sample_rate":10000000,"core:datatype":"cf16_le"}}'
            (folder.parent / sidecar.name).write_text(meta)
            (folder / "other.json").write_text(meta)
            with self.assertRaisesRegex(ValueError, r"uav1_6ft_burst1_1\.json"):
                read_iq(path)
            worker = Path(__file__).resolve().parents[1] / "backend" / "worker.py"
            proc = subprocess.run([sys.executable, "-B", str(worker), str(path)],
                                  input="{}\n", capture_output=True, text=True, timeout=20)
            self.assertEqual(proc.returncode, 1)
            message = json.loads(proc.stdout)
            self.assertEqual(message["type"], "fatal")
            self.assertIn(sidecar.name, message["message"])
            sidecar.write_text(meta)
            self.assertEqual(Recording(path).i.size, 2)

    def test_m100_preserves_iq_amplitude_and_frequency_sign(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "uav1_6ft_burst1_1.bin"
            path.with_suffix(".json").write_text('{"global":{"core:datatype":"cf16_le"}}')
            # Fs/4 tone. Squaring a component in float16 would overflow.
            path.write_bytes(struct.pack("<8e", 32768, 0, 0, 32768, -32768, 0, 0, -32768) * 128)
            recording = Recording(path)
            self.assertEqual(recording.i.size, 512)
            self.assertEqual(recording.metadata, {"format": "cf16_le", "sampleRateHz": 10_000_000,
                             "centerFrequencyHz": None, "defaultSampleRate": True})
            result = recording.render({"start": 0, "stop": 512, "envBlock": 64, "envMode": "rms",
                                       "nfft": 256, "windowLength": 256, "hopLength": 128})
            i, q = result["wave"]["series"]
            self.assertEqual(i["values"][:4], [32768, 0, -32768, 0])
            self.assertEqual(q["values"][:4], [0, 32768, 0, -32768])
            self.assertEqual(result["env"]["series"][0]["values"], [32768] * 8)
            spec = result["stft"]
            db = np.frombuffer(base64.b64decode(spec["db"]), dtype="<f4").reshape(256, 3)
            self.assertTrue(np.isfinite(db).all())
            np.testing.assert_array_equal(db.argmax(axis=0), [64, 64, 64])

    def test_m100_json_overrides_acquisition_in_hz(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "recording.BIN"
            path.write_bytes(struct.pack("<4e", -1.5, 2.25, 3.5, -4.75))
            meta = {"global": {"core:datatype": "cf16_le", "core:sample_rate": 8_000_000},
                    "captures": {"core:center_frequency": 2_406_500_000},
                    "annotations": {"core:sample_count": 2}}
            for as_array in (False, True):
                if as_array:
                    meta["captures"] = [{"core:frequency": 2_406_500_000}]
                    meta["annotations"] = [meta["annotations"]]
                path.with_suffix(".json").write_text(json.dumps(meta))
                recording = Recording(path)
                np.testing.assert_array_equal(recording.i, [-1.5, 3.5])
                np.testing.assert_array_equal(recording.q, [2.25, -4.75])
                self.assertEqual(recording.metadata, {"format": "cf16_le", "sampleRateHz": 8_000_000,
                                 "centerFrequencyHz": 2_406_500_000, "defaultSampleRate": False})

    def test_invalid_m100_data_and_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "uav2_9ft_burst3_4.bin"
            path.with_suffix(".json").write_text('{"global":{"core:datatype":"cf16_le"}}')
            for size in (0, 4, 9, 10):
                path.write_bytes(bytes(size))
                with self.assertRaisesRegex(ValueError, "4 字节"):
                    read_iq(path)
            path.write_bytes(struct.pack("<4e", 1, 2, 3, float("nan")))
            with self.assertRaisesRegex(ValueError, "Q 包含 NaN"):
                read_iq(path)
            path.write_bytes(bytes(8))
            for metadata, error in [
                ("{", "无法读取"),
                ('{"global":{"core:datatype":"ci16_le"}}', "cf16_le"),
                ('{"global":{"core:sample_rate":0}}', "采样率"),
                ('{"captures":{"core:center_frequency":"NaN"}}', "中心频率"),
                ('{"annotations":{"core:sample_count":3}}', "实际包含 2 对"),
            ]:
                path.with_suffix(".json").write_text(metadata)
                with self.assertRaisesRegex(ValueError, error):
                    read_iq(path)

    def test_overview_and_zoom_preserve_extrema_and_block_alignment(self):
        i = np.zeros(8194, dtype=np.int16)
        i[3000] = -32768
        q = np.full_like(i, 30000)
        raw = trace(i, q, 0, len(i), 1, "iq")
        self.assertEqual(min(raw["series"][0]["min"]), -32768)
        zoom = trace(i, q, 2999, 3002, 1, "iq")
        self.assertEqual(zoom["series"][0]["values"], [0, -32768, 0])
        self.assertEqual(zoom["time"], [2999, 3000, 3001])
        rms = trace(i, q, 3000, 8194, 512, "rms")
        self.assertEqual(rms["time"][0], 2815.5)
        self.assertEqual(rms["time"][-1], 8192.5)
        self.assertAlmostEqual(rms["series"][0]["values"][0], np.sqrt(30000.0**2 + 32768.0**2 / 512))
        self.assertEqual(rms["series"][0]["values"][-1], 30000)

    def test_rms_overview_is_one_ordered_curve_including_peaks_and_tail(self):
        block = 8
        i = np.zeros(20003 * block + 3)
        i[301 * block:302 * block] = 19
        i[875 * block:880 * block] = 3
        i[-3:] = 7
        q = np.zeros_like(i)
        overview = trace(i, q, 0, len(i), block, "rms")
        times = np.array(overview["time"])
        values = np.array(overview["series"][0]["values"])
        self.assertGreater(overview["stride"], 1)
        self.assertTrue(np.all(np.diff(times) > 0))
        self.assertEqual(times[values.argmax()], 301 * block + 3.5)
        self.assertEqual(values.max(), 19)
        self.assertEqual((times[-1], values[-1]), (len(i) - 2, 7))
        nearby = trace(i, q, 290 * block, 320 * block, block, "rms")
        visible = (times >= nearby["time"][0]) & (times <= nearby["time"][-1])
        np.testing.assert_array_equal(values[visible], np.interp(times[visible], nearby["time"], nearby["series"][0]["values"]))

    def test_each_frequency_band_matches_the_same_bins_of_the_complex_psd(self):
        # A stronger negative tone also detects accidental renormalization of the positive band.
        length, hop = 96, 31
        t = np.arange(40001)
        iq = np.exp(-2j * np.pi * .21 * t) + .3 * np.exp(2j * np.pi * .113 * t)
        start, stop = 635, 39301
        for nfft in [1025, 1030]:
            freq, times, psd = signal.spectrogram(iq, fs=1, nfft=nfft, noverlap=length-hop,
                window=np.hamming(length), detrend=False, return_onesided=False)
            visible = (times + hop/2 > start) & (times - hop/2 < stop)
            psd = psd[:, visible]
            reference = psd.mean(axis=1).max()
            result = spectrum(iq.real, iq.imag, start, stop, nfft, length, hop)
            self.assertEqual(result["firstTime"], times[visible][0] - hop/2)
            self.assertEqual(result["endTime"], times[visible][-1] + hop/2)
            step_f = round(result["freqStep"] * nfft)
            step_t = result["timeStep"] // hop
            actual = np.frombuffer(base64.b64decode(result["db"]), dtype="<f4").reshape(result["rows"], result["cols"])
            for name, mask in [("positive", freq >= 0), ("negative", freq < 0)]:
                band = result[name]
                matrix = psd[mask]
                rows = np.arange(0, len(matrix), step_f)
                cols = np.arange(0, matrix.shape[1], step_t)
                grouped = np.add.reduceat(np.add.reduceat(matrix, rows, axis=0), cols, axis=1)
                grouped /= np.minimum(len(matrix)-rows, step_f)[:, None] * np.minimum(matrix.shape[1]-cols, step_t)
                expected = 10*np.log10(np.maximum(grouped / reference, 1e-20))
                self.assertAlmostEqual(band["low"], freq[mask][0] - .5/nfft)
                self.assertAlmostEqual(band["high"], freq[mask][-1] + .5/nfft)
                np.testing.assert_allclose(actual[band["row"]:band["row"] + band["rows"]], expected, atol=2e-4)


if __name__ == "__main__":
    unittest.main()
