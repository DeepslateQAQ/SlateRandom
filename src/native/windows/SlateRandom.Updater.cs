// SPDX-License-Identifier: GPL-3.0-or-later
// Launched from the private download directory. The parent authenticates the
// release manifest and supplies its digest, never a URL or a list of targets.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

internal sealed class Updater : IDisposable
{
    private const string Application = "SlateRandom.exe";
    private const string Archive = "resources/app.asar";
    private const long MaxExpandedBytes = 1024L * 1024 * 1024;
    private static readonly string[] Required = {
        Application, Archive, "resources/windows/SlateRandom.Privileges.exe", "resources/windows/SlateRandom.Updater.exe",
        "resources.pak", "icudtl.dat", "v8_context_snapshot.bin", "locales/en-US.pak", "locales/zh-CN.pak"
    };
    // Only Electron and SlateRandom own these paths. In particular there is no
    // general extraction into the installation, even for a signed release.
    private static readonly HashSet<string> Allowed = new HashSet<string>(Required, StringComparer.Ordinal) {
        "chrome_100_percent.pak", "chrome_200_percent.pak", "d3dcompiler_47.dll", "dxcompiler.dll", "dxil.dll",
        "ffmpeg.dll", "libEGL.dll", "libGLESv2.dll", "LICENSE", "LICENSES.chromium.html", "snapshot_blob.bin",
        "version", "vk_swiftshader_icd.json", "vk_swiftshader.dll", "vulkan-1.dll"
    };
    private static readonly Regex Locale = new Regex(@"\Alocales/[a-z]{2,3}(?:-(?:[A-Z]{2}|[0-9]{3}))?\.pak\z");

    private sealed class Change
    {
        internal string Target, Incoming, Backup;
        internal FileStream Content;
        internal bool Existed, BackedUp, Installed;
    }

    private readonly List<Change> changes = new List<Change>();
    private readonly List<SafeFileHandle> directories = new List<SafeFileHandle>();
    private string application, root, download, work;
    private bool committed;

    private static int Main(string[] args)
    {
        try
        {
            using (Updater updater = new Updater()) updater.Run(args);
            return 0;
        }
        catch (Exception error)
        {
            try { WriteLine(Console.OpenStandardError(), "更新失败：" + error.Message); }
            catch (IOException) { /* The parent may already have closed its pipe. */ }
            return 1;
        }
    }

    private static void WriteLine(Stream stream, string line)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(line + "\n");
        stream.Write(bytes, 0, bytes.Length);
        stream.Flush();
    }

    private void Run(string[] args)
    {
        int pid;
        if (args.Length != 5 || !Int32.TryParse(args[0], out pid) || pid <= 0 ||
            !Regex.IsMatch(args[3], @"\A[0-9a-f]{64}\z") || (args[4] != "x64" && args[4] != "arm64"))
            throw new ArgumentException("更新参数无效，请从岩选内重新发起更新。");

        application = LocalPath(args[1]);
        root = Path.GetDirectoryName(application);
        string zip = LocalPath(args[2]);
        download = Path.GetDirectoryName(zip);
        if (!Same(Path.GetFileName(application), Application) || Directory.GetParent(root) == null ||
            !Same(Path.GetDirectoryName(typeof(Updater).Assembly.Location), download) ||
            !Same(Path.GetFullPath(Environment.CurrentDirectory), download) || !Same(Path.GetExtension(zip), ".zip") ||
            (download + "\\").StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase) ||
            (root + "\\").StartsWith(download + "\\", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("程序或更新包所在目录不安全。");

        // Keep the same kernel process object from identification to exit. A
        // later process reusing this PID cannot grant permission to install.
        using (SafeWaitHandle parent = OpenProcess(0x00100000 | 0x1000, false, pid)) // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        {
            int capacity = 1024;
            StringBuilder image = new StringBuilder(capacity);
            if (parent.IsInvalid || !QueryFullProcessImageName(parent, 0, image, ref capacity) ||
                !Same(Path.GetFullPath(image.ToString()), application))
                throw new InvalidOperationException("运行中的岩选与待更新程序不匹配。");

            PinTree(root);
            PinTree(download);
            Pin(Path.Combine(root, "resources"));
            Pin(Path.Combine(root, "resources", "windows"));
            Pin(Path.Combine(root, "locales"));
            if (!RegularFile(application) || !RegularFile(Path.Combine(root, Archive)) || !RegularFile(zip))
                throw new FileNotFoundException("缺少岩选程序文件或更新包。");

            FileOptions options = FileOptions.SequentialScan;
            // Only consume the app's own temporary download. Never remove a
            // caller's arbitrary ZIP, the running helper, or its directory.
            if (Same(Path.GetFileName(zip), "update.zip") && Regex.IsMatch(Path.GetFileName(download), @"\ASlateRandom-update-[a-zA-Z0-9]{6}\z"))
                options |= FileOptions.DeleteOnClose;
            using (FileStream input = new FileStream(zip, FileMode.Open, FileAccess.Read, FileShare.None, 65536, options))
            {
                using (SHA256 sha = SHA256.Create())
                    if (BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant() != args[3])
                        throw new InvalidDataException("更新包校验失败，请重新下载。");
                input.Position = 0;
                using (ZipArchive archive = new ZipArchive(input, ZipArchiveMode.Read, true))
                    Prepare(archive, "SlateRandom-win32-" + args[4] + "/");
            }

            if (WaitForSingleObject(parent, 0) != 258) throw new InvalidOperationException("岩选已在更新准备完成前退出。");
            WriteLine(Console.OpenStandardOutput(), "READY");
            // A crash, timeout or closed pipe before the parent accepts READY
            // must leave the running installation entirely untouched.
            Task<string> permission = Task.Run(() => new StreamReader(Console.OpenStandardInput(), Encoding.ASCII).ReadLine());
            if (!permission.Wait(10000) || permission.Result != "INSTALL")
                throw new InvalidOperationException("未收到岩选的安装确认，已取消更新。");
            if (WaitForSingleObject(parent, 30000) != 0)
                throw new TimeoutException("等待岩选退出超时，已取消更新。");
        }
        Install();
    }

    private static bool Same(string left, string right)
    {
        return String.Equals(left, right, StringComparison.OrdinalIgnoreCase);
    }

    private static string LocalPath(string path)
    {
        if (!Regex.IsMatch(path, @"\A[a-zA-Z]:\\") || path.IndexOf(':', 2) >= 0)
            throw new InvalidDataException("更新需要本地完整路径。");
        DriveType drive = new DriveInfo(Path.GetPathRoot(path)).DriveType;
        if (drive != DriveType.Fixed && drive != DriveType.Removable && drive != DriveType.Ram)
            throw new InvalidDataException("请将岩选移到本地磁盘或移动存储设备后再更新。");
        return Path.GetFullPath(path);
    }

    private void PinTree(string path)
    {
        DirectoryInfo parent = Directory.GetParent(path);
        if (parent == null) return;
        PinTree(parent.FullName);
        Pin(path);
    }

    // Open the link itself and deny delete sharing, so a directory cannot be
    // renamed out from underneath staged moves while waiting for the parent.
    private void Pin(string directory)
    {
        const uint backupSemantics = 0x02000000, openReparsePoint = 0x00200000;
        const uint listDirectory = 0x1, readAttributes = 0x80;
        SafeFileHandle handle = CreateFile(directory, listDirectory | readAttributes, FileShare.ReadWrite, IntPtr.Zero, FileMode.Open,
            backupSemantics | openReparsePoint, IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        directories.Add(handle);
        if ((File.GetAttributes(directory) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
            throw new InvalidDataException("更新目录不能包含符号链接或目录联接。");
    }

    private static bool RegularFile(string path)
    {
        FileAttributes attributes;
        try { attributes = File.GetAttributes(path); }
        catch (FileNotFoundException) { return false; }
        if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.ReadOnly)) != 0)
            throw new InvalidDataException("不能更新链接、目录或只读文件：" + Path.GetFileName(path));
        return true;
    }

    private void Prepare(ZipArchive archive, string prefix)
    {
        if (archive.Entries.Count > 256) throw new InvalidDataException("更新包中的文件过多。");
        HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long remaining = MaxExpandedBytes;
        byte[] buffer = new byte[65536];
        // Staging here keeps both directions of every rename on one volume,
        // even when the portable app is on USB and TEMP is on another disk.
        string candidate = Path.Combine(root, ".slate-update-" + Guid.NewGuid().ToString("N"));
        if (!CreateDirectory(candidate, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
        Pin(candidate);
        work = candidate;
        foreach (ZipArchiveEntry entry in archive.Entries)
        {
            // Windows PowerShell's Framework ZipFile may emit backslashes.
            string full = entry.FullName.Replace('\\', '/');
            if (!full.StartsWith(prefix, StringComparison.Ordinal)) throw new InvalidDataException("更新包的根目录或处理器架构不匹配。");
            string name = full.Substring(prefix.Length);
            bool directory = full.EndsWith("/", StringComparison.Ordinal);
            int attributes = entry.ExternalAttributes;
            int unixType = (attributes >> 16) & 0xf000;
            if (!seen.Add(name) || (attributes & (int)FileAttributes.ReparsePoint) != 0 ||
                (unixType != 0 && unixType != (directory ? 0x4000 : 0x8000)))
                throw new InvalidDataException("更新包包含链接、重复或异常的文件。");
            if (directory)
            {
                if (entry.Length != 0 || (name != "" && name != "resources/" && name != "resources/windows/" && name != "locales/"))
                    throw new InvalidDataException("更新包包含未知目录。");
                continue;
            }
            if ((!Allowed.Contains(name) && !Locale.IsMatch(name)) || (attributes & (int)FileAttributes.Directory) != 0)
                throw new InvalidDataException("更新包包含非程序文件或非法路径。");
            if (entry.Length <= 0 || entry.Length > remaining) throw new InvalidDataException("更新包中的文件大小异常。");
            remaining -= entry.Length;
            string target = name == Application ? application : Path.Combine(root, name.Replace('/', '\\'));
            string temp = Path.Combine(work, name.Replace('/', '_'));
            Change change = new Change { Target = target, Existed = RegularFile(target), Incoming = temp + ".new", Backup = temp + ".bak" };
            // Hold each new file exclusively until its turn to be published.
            change.Content = new FileStream(change.Incoming, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            if (name == Application) changes.Insert(0, change);
            else changes.Add(change);
            using (Stream source = entry.Open())
            {
                long left = entry.Length;
                int count;
                while ((count = source.Read(buffer, 0, buffer.Length)) > 0)
                {
                    if (count > left) throw new InvalidDataException("更新包解压长度异常。");
                    change.Content.Write(buffer, 0, count);
                    left -= count;
                }
                if (left != 0) throw new InvalidDataException("更新包不完整。");
                change.Content.Flush();
            }
        }
        foreach (string name in Required)
            if (!seen.Contains(name)) throw new InvalidDataException("更新包缺少必要文件：" + name);
    }

    private static void Move(string source, string destination)
    {
        // Chromium children and antivirus scanners may briefly retain handles.
        for (int attempt = 0; ; attempt++)
        {
            try { File.Move(source, destination); return; }
            catch (IOException error)
            {
                int code = error.HResult & 0xffff;
                if (attempt >= 30 || (code != 32 && code != 33 && code != 5)) throw;
            }
            catch (UnauthorizedAccessException) { if (attempt >= 30) throw; }
            Thread.Sleep(100);
        }
    }

    private static void Publish(Change change)
    {
        change.Content.Dispose();
        Move(change.Incoming, change.Target);
        change.Installed = true;
    }

    private void Install()
    {
        try
        {
            // Unpublish the executable first, publish it last. Never replace a
            // directory or overwrite an unplanned file that arrived after READY.
            foreach (Change change in changes)
            {
                if (RegularFile(change.Target) != change.Existed) throw new IOException("安装目录的内容已更改。");
                if (change.Existed)
                {
                    Move(change.Target, change.Backup);
                    change.BackedUp = true;
                }
                if (change != changes[0]) Publish(change);
            }
            Publish(changes[0]);
            Restart(false);
            committed = true;
        }
        catch (Exception)
        {
            Exception failure = null;
            for (int i = changes.Count - 1; i >= 0; --i)
            {
                Change change = changes[i];
                try
                {
                    if (change.Installed)
                    {
                        Move(change.Target, change.Incoming);
                        change.Installed = false;
                    }
                    if (change.BackedUp) Move(change.Backup, change.Target);
                }
                catch (Exception error) { failure = error; } // Still restore every other file.
            }
            if (failure == null)
            {
                try { Restart(true); }
                catch (Exception error) { failure = error; }
            }
            if (failure != null)
                MessageBox(IntPtr.Zero, "更新失败，无法自动恢复或重启岩选。请保留 data 目录并手动重新解压程序。\n" +
                    "未能还原的程序文件会保存在：" + work + "\n" + failure.Message, "岩选更新", 0x10);
            throw;
        }
    }

    private void Restart(bool rollback)
    {
        if (!RegularFile(application)) throw new FileNotFoundException("找不到可重新启动的岩选程序。");
        ProcessStartInfo start = new ProcessStartInfo(application) {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            Arguments = "\"--slate-updater-cleanup=" + Path.GetFileName(download) + "\"" + (rollback ? " --slate-updater-rollback" : "")
        };
        using (Process process = Process.Start(start))
            if (process == null) throw new InvalidOperationException("无法重新启动岩选。");
    }

    private static void DeleteTemporary(string file)
    {
        for (int attempt = 0; ; attempt++)
        {
            try { File.Delete(file); return; }
            catch (IOException error)
            {
                int code = error.HResult & 0xffff;
                if (attempt >= 10 || (code != 32 && code != 33)) throw;
                Thread.Sleep(100);
            }
        }
    }

    public void Dispose()
    {
        // Never recurse, delete untracked contents, or discard an unrecovered backup.
        foreach (Change change in changes)
        {
            try
            {
                change.Content.Dispose();
                if (!change.Installed) DeleteTemporary(change.Incoming);
                if (committed && change.BackedUp) DeleteTemporary(change.Backup);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        foreach (SafeFileHandle directory in directories) directory.Dispose();
        if (work == null) return;
        try { Directory.Delete(work); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeWaitHandle OpenProcess(uint access, bool inherit, int id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(SafeWaitHandle process, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeWaitHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security,
        FileMode mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectory(string path, IntPtr security);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBox(IntPtr owner, string text, string title, uint type);
}
