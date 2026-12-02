[Setup]
AppId=local.tabmemory.monitor.app
AppName=TabMemory
AppVersion={#AppVersion}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DefaultDirName={localappdata}\Programs\TabMemory
DisableProgramGroupPage=yes
OutputBaseFilename=TabMemory-Windows-x86_64-setup
UninstallDisplayIcon={app}\TabMemory.exe
SetupIconFile=..\src-tauri\icons\icon.ico
Compression=lzma2
SolidCompression=yes

[Files]
Source: "{#TargetDir}\tab-memory.exe"; DestDir: "{app}"; DestName: "TabMemory.exe"; Flags: ignoreversion
; MSVC links the loader statically. Tauri provides a sibling DLL on GNU targets.
Source: "{#TargetDir}\WebView2Loader.dll"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
Source: "{#TargetDir}\tabmemory-collector.exe"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#TargetDir}\tabmemory-bridge.exe"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "..\extension\manifest.json"; DestDir: "{app}\extension"; Flags: ignoreversion
Source: "..\extension\*.js"; DestDir: "{app}\extension"; Flags: ignoreversion
Source: "..\extension\icon-*.png"; DestDir: "{app}\extension"; Flags: ignoreversion
Source: "..\ui\assets\fonts\*-OFL.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion
; Original notices for the WebView2 loader from the Microsoft.Web.WebView2 1.0.3800.47 NuGet package.
Source: "..\third-party\webview2\*.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\TabMemory"; Filename: "{app}\TabMemory.exe"

[Registry]
Root: HKCU; Subkey: "Software\Google\Chrome\NativeMessagingHosts\local.tabmemory.monitor"; Flags: dontcreatekey uninsdeletekey

[Run]
Filename: "{app}\TabMemory.exe"; Description: "Open TabMemory"; Flags: postinstall nowait skipifsilent
