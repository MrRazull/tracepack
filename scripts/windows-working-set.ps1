param([Parameter(Mandatory = $true)][string]$ProcessIds)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class TracepackMemory {
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryCounters {
        public uint Size, PageFaultCount;
        public UIntPtr PeakWorkingSet, WorkingSet, PeakPagedPool, PagedPool;
        public UIntPtr PeakNonPagedPool, NonPagedPool, Pagefile, PeakPagefile, PrivateCommit, PrivateWorkingSet;
        public ulong SharedCommit;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int id);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr process);

    [DllImport("psapi.dll")]
    private static extern bool GetProcessMemoryInfo(IntPtr process, ref MemoryCounters counters, uint size);

    public static object Sum(int[] ids) {
        ulong privateBytes = 0, rssBytes = 0;
        foreach (int id in ids) {
            IntPtr process = OpenProcess(0x0410, false, id);
            if (process == IntPtr.Zero) continue;
            try {
                var counters = new MemoryCounters();
                counters.Size = (uint)Marshal.SizeOf(typeof(MemoryCounters));
                if (!GetProcessMemoryInfo(process, ref counters, counters.Size)) {
                    throw new InvalidOperationException("Windows does not expose a private working set for PID " + id);
                }
                privateBytes += counters.PrivateWorkingSet.ToUInt64();
                rssBytes += counters.WorkingSet.ToUInt64();
            } finally { CloseHandle(process); }
        }
        return new { privateBytes, rssBytes };
    }
}
'@

[TracepackMemory]::Sum([int[]]($ProcessIds.Split(','))) | ConvertTo-Json -Compress
