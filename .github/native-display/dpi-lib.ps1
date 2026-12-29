$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DisplayScale {
 [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint f,out uint paths,out uint modes);
 [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint f,ref uint n,IntPtr paths,ref uint m,IntPtr modes,IntPtr t);
 [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(IntPtr v);
 [DllImport("user32.dll")] static extern int DisplayConfigSetDeviceInfo(IntPtr v);
 [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
 [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr w,uint flags);
 [DllImport("user32.dll")] static extern int GetSystemMetrics(int x);
 [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m,int kind,out uint x,out uint y);
 [DllImport("shcore.dll")] static extern int GetScaleFactorForMonitor(IntPtr m,out int pct);
 public static string Read() {
   var old=SetThreadDpiAwarenessContext(new IntPtr(-4));
   try {
     var mon=MonitorFromWindow(IntPtr.Zero,1);
     uint x,y;int pct;
     int a=GetDpiForMonitor(mon,0,out x,out y), b=GetScaleFactorForMonitor(mon,out pct);
     return String.Format("monitor={0}x{1} dpi={2},{3} scale={4} codes={5},{6}",GetSystemMetrics(0),GetSystemMetrics(1),x,y,pct,a,b);
   } finally {SetThreadDpiAwarenessContext(old);}
 }
 public static int Apply(int percent) {
   uint n,m;int err=GetDisplayConfigBufferSizes(2,out n,out m); if(err!=0||n==0)return err==0?-1:err;
   IntPtr p=Marshal.AllocHGlobal(checked((int)n*128)),q=Marshal.AllocHGlobal(checked((int)m*128)),v=Marshal.AllocHGlobal(32);
   try {
    err=QueryDisplayConfig(2,ref n,p,ref m,q,IntPtr.Zero); if(err!=0||n==0)return err==0?-2:err;
    Marshal.WriteInt32(v,0,-3); Marshal.WriteInt32(v,4,32);
    for(int j=0;j<3;j++) Marshal.WriteInt32(v,8+4*j,Marshal.ReadInt32(p,4*j));
    err=DisplayConfigGetDeviceInfo(v);if(err!=0)return err;
    int min=Marshal.ReadInt32(v,20), current=Marshal.ReadInt32(v,24), max=Marshal.ReadInt32(v,28);
    Console.WriteLine("scale range {0}/{1}/{2}",min,current,max);
    int target=min+(percent-100)/25; if(target>max)return -3;
    Marshal.WriteInt32(v,0,-4);Marshal.WriteInt32(v,4,24);Marshal.WriteInt32(v,20,target);
    return DisplayConfigSetDeviceInfo(v);
   }finally{Marshal.FreeHGlobal(v);Marshal.FreeHGlobal(q);Marshal.FreeHGlobal(p);}
 }
}
'@
Write-Output "Session $((Get-Process -Id $PID).SessionId) interactive $([Environment]::UserInteractive)"
Write-Output ([DisplayScale]::Read())
