using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Windows;
using Microsoft.Win32;
using TerminalV.Cli;
using TerminalV.Data;
using TerminalV.Localization;

namespace TerminalV;

internal static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
        // DI setup for IStringLocalizerFactory: initialize localization before any UI.
        LocalizationService.Initialize();

        if (args.Length > 0 && args[0].Equals("--host", StringComparison.OrdinalIgnoreCase))
        {
            TerminalV.Host.SessionHost.Run();
            return 0;
        }

        if (args.Length >= 5 && args[0].Equals("--extensions-host", StringComparison.OrdinalIgnoreCase))
        {
            var extApp = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            var exitCode = 0;
            extApp.Startup += (_, _) => _ = Task.Run(async () =>
            {
                try
                {
                    exitCode = await TerminalV.Extensions.ExtensionHostProcess.RunAsync(
                        args[1],
                        args[2],
                        int.TryParse(args[3], out var gen) ? gen : 0,
                        args[4],
                        args.Length > 5 && !string.IsNullOrWhiteSpace(args[5]) ? args[5] : null,
                        () => extApp.Dispatcher.BeginInvokeShutdown(System.Windows.Threading.DispatcherPriority.Normal));
                }
                catch
                {
                    exitCode = 1;
                    extApp.Dispatcher.BeginInvokeShutdown(System.Windows.Threading.DispatcherPriority.Normal);
                }
            });
            extApp.Run();
            return exitCode;
        }

        if (args.Length >= 2 && args[0].Equals("--pick-background", StringComparison.OrdinalIgnoreCase))
        {
            HideConsole();
            return PickBackgroundProcess(args[1]);
        }

        var isElevatedLaunch = args.Length == 1 && args[0].Equals("--elevated", StringComparison.OrdinalIgnoreCase);
        if (args.Length > 0 && !isElevatedLaunch)
        {
            Console.OutputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
            Console.InputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
            try
            {
                return App.RunCli(args);
            }
            finally
            {
                Console.Out.Flush();
                Console.Error.Flush();
            }
        }

        HideConsole();
        RegisterRunAsAdminLayer();
        if (!isElevatedLaunch && !IsAdministrator() &&
            !string.Equals(Environment.GetEnvironmentVariable("TERMINALV_NO_ELEVATE"), "1", StringComparison.Ordinal))
        {
            if (TryElevate())
            {
                return 0;
            }
        }
        DesktopInstanceLease? lease;
        try
        {
            lease = DesktopInstanceLease.TryAcquire(AppPaths.Root);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            var loc = LocalizationService.Localizer;
            MessageBox.Show(
                loc["Error_DataAccess"] + "\n\n" + ex.Message,
                loc["Window_Title"], MessageBoxButton.OK, MessageBoxImage.Error);
            return 1;
        }

        using var desktopInstance = lease;
        if (desktopInstance is null)
        {
            var loc = LocalizationService.Localizer;
            MessageBox.Show(
                loc["Info_AlreadyRunning"],
                loc["Window_Title"], MessageBoxButton.OK, MessageBoxImage.Information);
            return 0;
        }

        var app = new App();
        app.InitializeComponent();
        app.Run();
        return 0;
    }

    internal static bool IsAdministrator()
    {
        try
        {
            using var identity = WindowsIdentity.GetCurrent();
            return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch
        {
            return false;
        }
    }

    private static void RegisterRunAsAdminLayer()
    {
        try
        {
            var exe = Environment.ProcessPath;
            if (string.IsNullOrWhiteSpace(exe) ||
                !string.Equals(Path.GetFileName(exe), "TerminalV.exe", StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(exe))
            {
                return;
            }

            using var key = Registry.CurrentUser.CreateSubKey(
                @"Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers",
                writable: true);
            key?.SetValue(exe, "~ RUNASADMIN", RegistryValueKind.String);
        }
        catch
        {
        }
    }

    private static bool TryElevate()
    {
        try
        {
            var exe = Environment.ProcessPath;
            if (string.IsNullOrWhiteSpace(exe) ||
                !string.Equals(Path.GetFileName(exe), "TerminalV.exe", StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(exe))
            {
                return false;
            }

            using var proc = Process.Start(new ProcessStartInfo(exe, "--elevated")
            {
                UseShellExecute = true,
                Verb = "runas",
                WorkingDirectory = Path.GetDirectoryName(exe) ?? AppContext.BaseDirectory
            });
            return proc is not null;
        }
        catch
        {
            return false;
        }
    }

    private static int PickBackgroundProcess(string outputPath)
    {
        try
        {
            try
            {
                using var db = new AppDatabase();
                var lang = db.LoadSettings().Language == "en" ? "en" : "ru";
                var culture = new System.Globalization.CultureInfo(lang);
                System.Globalization.CultureInfo.CurrentCulture = culture;
                System.Globalization.CultureInfo.CurrentUICulture = culture;
                LocalizationService.ApplyLanguage(lang);
            }
            catch
            {
            }

            var loc = LocalizationService.Localizer;
            var dialog = new Microsoft.Win32.OpenFileDialog
            {
                Title = loc["Dialog_BackgroundTitle"],
                Filter = loc["Dialog_ImageFilter"],
                CheckFileExists = true,
                DereferenceLinks = true,
                Multiselect = false
            };
            if (dialog.ShowDialog() == true && !string.IsNullOrWhiteSpace(dialog.FileName))
            {
                File.WriteAllText(outputPath, dialog.FileName, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                Environment.Exit(0);
                return 0;
            }
        }
        catch (Exception ex)
        {
            Diagnostics.Diag.Log("bridge", "PickBackgroundProcess failed", ex.ToString());
        }

        Environment.Exit(1);
        return 1;
    }

    private static void HideConsole()
    {
        var hwnd = GetConsoleWindow();
        if (hwnd != IntPtr.Zero)
        {
            ShowWindow(hwnd, SwHide);
        }

        FreeConsole();
    }

    private const int SwHide = 0;

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("kernel32.dll")]
    private static extern bool FreeConsole();
}
