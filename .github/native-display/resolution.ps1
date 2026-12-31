Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class VideoMode {
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool EnumDisplaySettings(string device,int mode,IntPtr dm);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int ChangeDisplaySettings(IntPtr dm,uint flags);
 public static int Select() {
  var p=Marshal.AllocHGlobal(4096);
  try {
   int best=-1,score=-1;
   var list=new SortedSet<string>();
   for (int i=0;i<1024;i++) {
    Marshal.WriteInt16(p,68,220);Marshal.WriteInt16(p,70,0);
    if(!EnumDisplaySettings(null,i,p))break;
    int width=Marshal.ReadInt32(p,172),height=Marshal.ReadInt32(p,176),bits=Marshal.ReadInt32(p,168);
    if(bits!=32) continue;
    list.Add(width+"x"+height);
    int q=width*height;
    if(width==1920 && height==1080)q=Int32.MaxValue;
    if(q>score){best=i;score=q;}
   }
   Console.WriteLine("modes "+string.Join(" ",list));
   if(best<0||!EnumDisplaySettings(null,best,p))return -1;
   Marshal.WriteInt32(p,72,0x180000);
   return ChangeDisplaySettings(p,0);
  }finally{Marshal.FreeHGlobal(p);}
 }
}
'@
Write-Output "set-resolution $([VideoMode]::Select())"
Start-Sleep -Seconds 2
Write-Output "actual $([DisplayScale]::Read())"
Write-Output "fonts $((Get-ChildItem 'C:\Windows\Fonts' | Where-Object Name -match 'msyh|simsun|deng|notosans(cjk|sc)|simhei' | Select-Object -ExpandProperty Name) -join ',')"
