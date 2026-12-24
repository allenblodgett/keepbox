; Keepbox for Windows: a per-user installer (Inno Setup 6). Built by scripts/package.ps1,
; which publishes the app and passes AppVersion, Arch and SourceDir:
;   ISCC /DAppVersion=0.1.0 /DArch=x64 /DSourceDir=<published app> installer\Keepbox.iss
; No administrator rights: it installs to %LOCALAPPDATA%\Programs\Keepbox for the person
; running it. Signing (when a certificate is chosen) is done by package.ps1.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Arch
  #define Arch "x64"
#endif
#ifndef SourceDir
  #error Pass /DSourceDir=<the published app folder>
#endif

[Setup]
AppId={{6B0C3F2E-5A7D-4E8B-9C1A-2F4D8E6A1B3C}
AppName=Keepbox
AppVersion={#AppVersion}
AppVerName=Keepbox {#AppVersion}
AppPublisher=Keepbox
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Keepbox
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
#if Arch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif
; Windows 10 2004 or later (the Cloud Files API and the Windows App SDK).
MinVersion=10.0.19041
OutputDir=..\dist
OutputBaseFilename=Keepbox-Setup-{#AppVersion}-{#Arch}
SetupIconFile=..\src\Keepbox.Windows\Assets\Keepbox.ico
UninstallDisplayIcon={app}\Keepbox.exe
UninstallDisplayName=Keepbox
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
; A running Keepbox (in the tray) is closed for an upgrade, and started again after.
CloseApplications=force
RestartApplications=no

[Tasks]
Name: "startup"; Description: "Open Keepbox when I sign in to Windows"; GroupDescription: "When you sign in:"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion createallsubdirs

[InstallDelete]
; An upgrade replaces the app's files rather than leaving old ones beside the new.
Type: filesandordirs; Name: "{app}\*"

[Icons]
Name: "{userprograms}\Keepbox"; Filename: "{app}\Keepbox.exe"

[Registry]
; The same value the app's General ▸ "Open Keepbox when you sign in" switch sets.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Keepbox"; \
  ValueData: """{app}\Keepbox.exe"" --background"; Tasks: startup; Flags: uninsdeletevalue

[Run]
Filename: "{app}\Keepbox.exe"; Description: "Open Keepbox"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; Synced folders leave File Explorer: files only in the cloud go, downloaded ones stay as
; ordinary files. Accounts are signed out. Nothing is deleted on the server.
Filename: "{app}\Keepbox.exe"; Parameters: "--uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "ReleaseSyncRoots"

[Code]
// Keepbox runs in the tray: close it before uninstalling (its files are in use otherwise).
function InitializeUninstall(): Boolean;
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM Keepbox.exe /F', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Sleep(500);
  Result := True;
end;
