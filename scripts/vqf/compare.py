"""Compare the shipped WASM to VQF 2.1.2 from the Python wheel.

Bundle the wrapper with esbuild src/main/telemetry/vqf.ts --bundle --platform=node
--outfile=<bundle.cjs>, then call python scripts/vqf/compare.py <bundle.cjs>.
"""
import json
from importlib.metadata import version
from pathlib import Path
import subprocess
import sys

import numpy as np
from vqf import offlineVQF

if version("vqf") != "2.1.2":
    raise ValueError("Expected vqf 2.1.2")

node = """
const { offlineOrientation } = require(process.argv[1]);
const cases = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const out = cases.map(({ gyro, accel, hz }) => Array.from(offlineOrientation(
  Float64Array.from(gyro), Float64Array.from(accel), hz)));
process.stdout.write(JSON.stringify(out));
"""
cases, official = [], []
for hz, count, moving in [(100, 1000, False), (100, 35000, True), (199, 6000, True)]:
    t = np.arange(count)/hz
    pitch = 0.55 + (0.40*np.sin(0.9*t) if moving else np.zeros_like(t))
    linear = 2*np.sin(1.13*t) if moving else np.zeros_like(t)
    accel = np.column_stack((linear, 9.80665*np.sin(pitch), 9.80665*np.cos(pitch)))
    gyro = np.zeros_like(accel)
    if moving:
        gyro[:, 0] = 0.36*np.cos(0.9*t) + 0.012
        gyro[:, 2] = 0.46*np.cos(0.51*t)
    official.append(offlineVQF(gyro, accel, None, 1/hz, {"tauAcc": 3.0})["quat6D"])
    cases.append({"hz": hz, "gyro": gyro.ravel().tolist(), "accel": accel.ravel().tolist()})

result = subprocess.run(["node", "-e", node, str(Path(sys.argv[1]).resolve())],
                        input=json.dumps(cases), text=True, capture_output=True, check=True)
for case, ref, values in zip(cases, official, json.loads(result.stdout), strict=True):
    wasm = np.asarray(values).reshape(ref.shape)
    # q and -q represent the same orientation.
    error = np.minimum(np.linalg.norm(wasm-ref, axis=1), np.linalg.norm(wasm+ref, axis=1))
    print(f'{case["hz"]} Hz / {len(ref)} records, max quaternion error {error.max():.3g}')
    if not np.isfinite(error).all() or error.max() > 1e-9:
        raise AssertionError("WASM diverges from the official VQF wheel")
