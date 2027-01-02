# Mouse, keys, clipboard and pictures of the whole screen. One line in, one line out.
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public struct P { public int X, Y; } public struct R { public int L, T, W, B; }
public static class Dpi {
  [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint f, out uint p, out uint m);
  [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint f, ref uint p, byte[] ps, ref uint m, byte[] ms, IntPtr t);
  [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(byte[] b);
  [DllImport("user32.dll")] static extern int DisplayConfigSetDeviceInfo(byte[] b);
  static byte[] Head(int type, int size, byte[] path) { var b = new byte[size]; BitConverter.GetBytes(type).CopyTo(b, 0); BitConverter.GetBytes(size).CopyTo(b, 4); Array.Copy(path, 0, b, 8, 12); return b; }
  public static string Set(int steps) {
    uint p, m; GetDisplayConfigBufferSizes(2, out p, out m); var ps = new byte[p * 72]; var ms = new byte[m * 64]; int q = QueryDisplayConfig(2, ref p, ps, ref m, ms, IntPtr.Zero);
    var g = Head(-3, 32, ps); int a = DisplayConfigGetDeviceInfo(g); var s = Head(-4, 24, ps); BitConverter.GetBytes(steps).CopyTo(s, 20); int c = DisplayConfigSetDeviceInfo(s);
    return q + " " + a + " " + c + " from " + BitConverter.ToInt32(g, 20) + " " + BitConverter.ToInt32(g, 24) + " " + BitConverter.ToInt32(g, 28);
  }
}
public static class U {
  public delegate bool E(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, int d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref P p);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out R r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int t, bool r);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool EnumWindows(E e, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  public static string Name(IntPtr h) { var s = new StringBuilder(300); GetWindowText(h, s, 300); return s.ToString(); }
  public static IntPtr Find(string t) { IntPtr f = IntPtr.Zero; EnumWindows((h, l) => { if (IsWindowVisible(h) && Name(h).StartsWith(t)) { f = h; return false; } return true; }, IntPtr.Zero); return f; }
}
'@
if (-not [U]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][U]::SetProcessDPIAware() }; $none = [UIntPtr]::Zero; $app = [IntPtr]::Zero
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $a = $line.Split("`t"); $out = 'ok'
  try { switch ($a[0]) {
    'find' { $app = [U]::Find($a[1]); $out = [string]$app }
    'size' { $r = New-Object R; [void][U]::GetClientRect($app, [ref]$r); $p = New-Object P; [void][U]::ClientToScreen($app, [ref]$p); $out = "$($p.X) $($p.Y) $($r.W) $($r.B)" }
    'at' { $p = New-Object P; $p.X = [int]$a[1]; $p.Y = [int]$a[2]; [void][U]::ClientToScreen($app, [ref]$p); [void][U]::SetCursorPos($p.X, $p.Y); [U]::mouse_event(1, 1, 0, 0, $none); [U]::mouse_event(1, -1, 0, 0, $none) }
    'down' { [U]::mouse_event(2, 0, 0, 0, $none) }
    'up' { [U]::mouse_event(4, 0, 0, 0, $none) }
    'right' { [U]::mouse_event(8, 0, 0, 0, $none); [U]::mouse_event(16, 0, 0, 0, $none) }
    'keys' { [System.Windows.Forms.SendKeys]::SendWait($a[1]) }
    'clip' { [System.Windows.Forms.Clipboard]::SetText($a[1]) }
    'picture' { $b = New-Object System.Drawing.Bitmap 60, 40; [System.Windows.Forms.Clipboard]::SetImage($b) }
    'move' { [void][U]::MoveWindow($app, [int]$a[1], [int]$a[2], [int]$a[3], [int]$a[4], $true) }
    'show' { [void][U]::ShowWindow($app, [int]$a[1]) }
    'dense' { $out = [Dpi]::Set([int]$a[1]) }
    'front' { [void][U]::SetForegroundWindow($app) }
    'who' { $out = [U]::Name([U]::GetForegroundWindow()) }
    'shot' { $s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $b = New-Object System.Drawing.Bitmap $s.Width, $s.Height; $g = [System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(0, 0, 0, 0, $b.Size); $b.Save($a[1]); $g.Dispose(); $b.Dispose() }
    'memory' { $n = 0; $t = @(); Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'wabi|msedgewebview2' } | ForEach-Object { $w = (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).PrivateMemorySize64 / 1MB; $n += $w; $k = if ($_.CommandLine -match 'discord\\EBWebView|\\discord"') { 'discord' } else { '' }; $t += "$($_.Name.Replace('.exe',''))$k`:$([int]$w)" }; $out = "$([int]$n) $($t -join ' ')" }
  } } catch { $out = 'FAULT ' + $_.Exception.Message.Replace("`r", ' ').Replace("`n", ' ') }
  [Console]::Out.WriteLine($out); [Console]::Out.Flush()
}
