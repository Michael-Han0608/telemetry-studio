"""Rebuild the in-process filter with ziglang==0.13.0 and vqf==2.1.2 (build only).
Run python scripts/vqf/build.py after installing both wheels into the same environment.
"""
import base64
from importlib.metadata import distribution
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[2]
pkg = distribution("vqf")
if pkg.version != "2.1.2" or distribution("ziglang").version != "0.13.0":
    raise ValueError("Expected vqf 2.1.2 and ziglang 0.13.0")
cpp = pkg.locate_file("vqf/cpp")
with tempfile.TemporaryDirectory() as work:
    wasm = Path(work) / "offline.wasm"
    subprocess.run([sys.executable, "-m", "ziglang", "c++", "-target", "wasm32-wasi",
                    "-mexec-model=reactor", "-nostdlib++", "-std=c++14", "-D_LIBCPP_PSTL_CPU_BACKEND_SERIAL", "-D_LIBCPP_DISABLE_AVAILABILITY", "-D_LIBCPP_HAS_NO_THREADS", "-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_NONE", "-O3", "-DNDEBUG", "-fno-exceptions", "-fno-rtti",
                    "-Wl,--export=estimate", "-Wl,--export=reserve", "-Wl,--export=release", "-Wl,--strip-all",
                    "-I", distribution("ziglang").locate_file("ziglang/lib/libcxx/include"),
                    "-I", cpp, cpp / "vqf.cpp", cpp / "offline_vqf.cpp",
                    root / "scripts/vqf/bridge.cpp", "-o", wasm], check=True)
    contents = base64.b64encode(wasm.read_bytes()).decode()
    (root / "src/main/telemetry/vqfModule.ts").write_text(
        "// Generated with scripts/vqf/build.py from VQF 2.1.2 (MIT, see LICENSE-VQF).\n"
        + "export const vqfModule = '" + contents + "'\n", encoding="ascii")


