# Remote Desk input helper for Windows. Reads commands on stdin, moves the mouse and types keys.
# Commands: move s nx ny | down|up btn s nx ny clicks | scroll dx dy | key vk 0|1 ext | text <base64> | release | info
# (C# is kept to version 5 so Windows PowerShell 5.1 can compile it.)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

public static class RemoteDeskInput {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }

  delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr data);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);

  const uint MOVE = 0x0001, LEFTDOWN = 0x0002, LEFTUP = 0x0004, RIGHTDOWN = 0x0008, RIGHTUP = 0x0010,
    WHEEL = 0x0800, HWHEEL = 0x1000, VIRTUALDESK = 0x4000, ABSOLUTE = 0x8000;
  const uint KEY_EXTENDED = 0x0001, KEY_UP = 0x0002, KEY_UNICODE = 0x0004;

  static List<RECT> screens = new List<RECT>();
  static bool leftHeld = false, rightHeld = false;
  static Dictionary<ushort, bool> keysHeld = new Dictionary<ushort, bool>(); // vk -> extended

  static void LoadScreens() {
    List<RECT> found = new List<RECT>();
    MonitorEnumProc cb = delegate(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr data) {
      MONITORINFO info = new MONITORINFO();
      info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      if (GetMonitorInfo(monitor, ref info)) {
        if ((info.dwFlags & 1) != 0) found.Insert(0, info.rcMonitor); // main screen first
        else found.Add(info.rcMonitor);
      }
      return true;
    };
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero);
    screens = found;
  }

  static string Report() {
    LoadScreens();
    StringBuilder sb = new StringBuilder("{\"trusted\":true,\"capture\":true,\"screens\":[");
    for (int i = 0; i < screens.Count; i++) {
      RECT r = screens[i];
      if (i > 0) sb.Append(",");
      sb.Append("{\"x\":" + r.left + ",\"y\":" + r.top + ",\"w\":" + (r.right - r.left) + ",\"h\":" + (r.bottom - r.top) + "}");
    }
    return sb.Append("]}").ToString();
  }

  static void Send(INPUT input) {
    SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
  }

  static void Mouse(uint flags, int s, double nx, double ny) {
    if (screens.Count == 0) return;
    if (s < 0 || s >= screens.Count) s = 0;
    RECT r = screens[s];
    double x = r.left + nx * (r.right - r.left - 1);
    double y = r.top + ny * (r.bottom - r.top - 1);
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    INPUT input = new INPUT();
    input.type = 0;
    input.u.mi.dx = (int)Math.Round((x - vx) * 65535.0 / Math.Max(1, vw - 1));
    input.u.mi.dy = (int)Math.Round((y - vy) * 65535.0 / Math.Max(1, vh - 1));
    input.u.mi.dwFlags = MOVE | ABSOLUTE | VIRTUALDESK | flags;
    Send(input);
  }

  static void Button(uint flags) {
    INPUT input = new INPUT();
    input.type = 0;
    input.u.mi.dwFlags = flags;
    Send(input);
  }

  static void Wheel(uint flags, int amount) {
    if (amount == 0) return;
    INPUT input = new INPUT();
    input.type = 0;
    input.u.mi.dwFlags = flags;
    input.u.mi.mouseData = unchecked((uint)amount);
    Send(input);
  }

  static void Key(ushort vk, bool down, bool extended) {
    INPUT input = new INPUT();
    input.type = 1;
    input.u.ki.wVk = vk;
    input.u.ki.dwFlags = (down ? 0 : KEY_UP) | (extended ? KEY_EXTENDED : 0);
    Send(input);
    if (down) keysHeld[vk] = extended; else keysHeld.Remove(vk);
  }

  static void Text(string s) {
    foreach (char c in s) {
      for (int up = 0; up < 2; up++) {
        INPUT input = new INPUT();
        input.type = 1;
        input.u.ki.wScan = c;
        input.u.ki.dwFlags = KEY_UNICODE | (up == 1 ? KEY_UP : 0);
        Send(input);
      }
    }
  }

  static void Release() {
    if (leftHeld) { Button(LEFTUP); leftHeld = false; }
    if (rightHeld) { Button(RIGHTUP); rightHeld = false; }
    foreach (KeyValuePair<ushort, bool> k in new List<KeyValuePair<ushort, bool>>(keysHeld)) Key(k.Key, false, k.Value);
  }

  static double Num(string s) { return double.Parse(s, CultureInfo.InvariantCulture); }

  static void Handle(string line) {
    string[] p = line.Trim().Split(' ');
    switch (p[0]) {
      case "move":
        Mouse(0, int.Parse(p[1]), Num(p[2]), Num(p[3]));
        break;
      case "down":
      case "up": {
        bool right = p[1] == "2", down = p[0] == "down";
        Mouse(right ? (down ? RIGHTDOWN : RIGHTUP) : (down ? LEFTDOWN : LEFTUP), int.Parse(p[2]), Num(p[3]), Num(p[4]));
        if (right) rightHeld = down; else leftHeld = down;
        break;
      }
      case "scroll":
        // The viewer sends pixels; one wheel notch is 120.
        Wheel(HWHEEL, (int)Math.Round(-Num(p[1]) * 1.2));
        Wheel(WHEEL, (int)Math.Round(Num(p[2]) * 1.2));
        break;
      case "key":
        Key(ushort.Parse(p[1]), p[2] == "1", p.Length > 3 && p[3] == "1");
        break;
      case "text":
        Text(Encoding.UTF8.GetString(Convert.FromBase64String(p[1])));
        break;
      case "release":
        Release();
        break;
      case "info":
        Console.Out.WriteLine(Report());
        Console.Out.Flush();
        break;
    }
  }

  public static void Run() {
    // Use real pixels, so positions match the picture on scaled screens.
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
    catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
    SetThreadExecutionState(0x80000003); // keep the PC and its screen awake while the host runs
    Console.Out.WriteLine(Report());
    Console.Out.Flush();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      try { Handle(line); } catch (Exception) { /* ignore a bad command */ }
    }
    Release();
  }
}
'@

[RemoteDeskInput]::Run()
