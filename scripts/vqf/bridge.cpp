// Small, non-WASI-facing boundary to the upstream offlineVQF 6D algorithm.
// Example build in scripts/vqf/build.py. JS owns the lifetime of this instance.
#include "offline_vqf.hpp"
#include <stdlib.h>

// The only C++ runtime operations used by VQF are array allocation and deletion.
void* operator new[](size_t bytes) {
    void* ptr = malloc(bytes);
    if (!ptr) abort();
    return ptr;
}
void operator delete[](void* ptr) noexcept { free(ptr); }
extern "C" void release(double* ptr) { free(ptr); }

extern "C" double* estimate(int n, double dt, double tau, double* input) {
    VQFParams params;
    params.tauAcc = tau;
    // Six inputs and four outputs per sample, separate contiguous blocks.
    double* out = input + n*6;
    offlineVQF(input, input + n*3, nullptr, n, dt, params, out,
               nullptr, nullptr, nullptr, nullptr, nullptr, nullptr);
    return out;
}

extern "C" double* reserve(int n) {
    return static_cast<double*>(malloc(n*10*sizeof(double)));
}

