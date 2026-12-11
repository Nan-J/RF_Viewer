"""Regression checks for complex spectra, time alignment, and integer IQ."""
import base64
import tempfile
import unittest
from pathlib import Path
import sys

import h5py
import numpy as np
from scipy import signal
from scipy.io import savemat

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from worker import read_iq, spectrum, trace


class SignalTests(unittest.TestCase):
    def test_mat_layouts(self):
        samples = np.array([1, 2, -3, 5], dtype=np.int16)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "iq.mat"
            savemat(path, {"i": samples[:, None], "q": -samples}, do_compression=True)
            i, q = read_iq(path)
            np.testing.assert_array_equal(i, samples)
            np.testing.assert_array_equal(q, -samples)
            dtype = [("real", "f4"), ("imag", "f4")]
            with h5py.File(path, "w") as mat:
                mat["IQ"] = np.array(list(zip(samples, -samples)), dtype=dtype)[None, :]
            i, q = read_iq(path)
            np.testing.assert_array_equal(i, samples)
            np.testing.assert_array_equal(q, -samples)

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
