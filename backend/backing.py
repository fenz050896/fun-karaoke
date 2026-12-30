"""Split Demucs vocals using the UVR MDX-Net Karaoke 2 instrumental estimate."""

import hashlib
import sys
import urllib.request
from pathlib import Path

import numpy as np
import onnxruntime as ort
import soundfile as sf

MODEL = "UVR_MDXNET_KARA_2.onnx"
URL = "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/" + MODEL
SHA256 = "bf32e15105a09c0f7dddd2b67346146334d6f3ecb399ed7638eba2ab07cbf5f4"
# UVR model_data.json specifies 2048 bins, 256 frames, 5120 FFT and 1.065 compensation.
FFT = 5120
HOP = 1024
FRAMES = 256
BINS = 2048
WINDOW = np.hanning(FFT + 1)[:-1].astype(np.float32)
CHUNK = HOP * (FRAMES - 1)
MARGIN = HOP * 16


def model_path(cache: Path) -> Path:
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / MODEL
    candidate = path if path.exists() else path.with_suffix(".part")
    if candidate != path:
        with urllib.request.urlopen(URL, timeout=90) as response:
            candidate.write_bytes(response.read())
    if hashlib.sha256(candidate.read_bytes()).hexdigest() != SHA256:
        raise ValueError("UVR Karaoke 2 model checksum mismatch")
    if candidate != path:
        candidate.replace(path)
    return path


def estimate_backing(session, samples):
    padded = np.pad(samples.T, ((0, 0), (FFT // 2, FFT // 2)), mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(padded, FFT, axis=1)[:, ::HOP]
    spectrum = np.fft.rfft(frames * WINDOW, axis=-1)
    bins = spectrum[:, :, :BINS].transpose(0, 2, 1)
    # Model channels are left real/imaginary, then right real/imaginary.
    features = np.stack((bins.real, bins.imag), axis=1).reshape(1, 4, BINS, FRAMES)
    features[:, :, :3] = 0
    output = session.run(None, {session.get_inputs()[0].name: features.astype(np.float32)})[0][0]
    spectrum.fill(0)
    spectrum[:, :, :BINS] = (output[::2] + 1j * output[1::2]).transpose(0, 2, 1)
    frames = np.fft.irfft(spectrum, axis=-1) * WINDOW
    signal = np.zeros_like(padded)
    weight = np.zeros(padded.shape[1], dtype=np.float32)
    for index in range(FRAMES):
        span = slice(index * HOP, index * HOP + FFT)
        signal[:, span] += frames[:, index]
        weight[span] += WINDOW ** 2
    center = slice(FFT // 2, -FFT // 2)
    return (signal[:, center] / weight[center]).T * 1.065


def split_vocals(directory: Path, cache: Path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    session = ort.InferenceSession(str(model_path(cache)), options, providers=["CPUExecutionProvider"])
    with sf.SoundFile(directory / "vocals.wav") as source:
        if source.samplerate != 44100 or source.channels != 2:
            raise ValueError("Expected stereo 44.1 kHz Demucs vocals")
        with sf.SoundFile(directory / "backing.wav", "w", 44100, 2, subtype="FLOAT") as backing, \
             sf.SoundFile(directory / "lead.wav", "w", 44100, 2, subtype="FLOAT") as lead:
            for start in range(0, len(source), CHUNK - 2 * MARGIN):
                # Discard edge predictions where the model lacks context.
                left = max(0, MARGIN - start)
                source.seek(max(0, start - MARGIN))
                block = source.read(CHUNK - left, dtype="float32")
                samples = np.pad(block, ((left, CHUNK - left - len(block)), (0, 0)))
                span = slice(MARGIN, MARGIN + min(CHUNK - 2 * MARGIN, len(source) - start))
                background = estimate_backing(session, samples)[span]
                backing.write(background)
                lead.write(samples[span] - background)


if __name__ == "__main__":
    split_vocals(Path(sys.argv[1]), Path(sys.argv[2]))
