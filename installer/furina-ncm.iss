; FurinaNCM Windows Installer (Inno Setup 6)
; Features:
; - Per-user install by default (no UAC prompt required; optional all-users dialog)
; - Custom install directory always selectable (DisableDirPage=no)
; - Bundles 64-bit furina-ncm.exe + libmpv-2.dll side-by-side
; - Lossless preservation & migration of NetEase login session (session.enc), SQLite library/playback memory (furina.db), and cover cache (%APPDATA%\FurinaNCM)
; - Graceful stop of running dev/portable/previous FurinaNCM before install & clean relocation cleanup

#ifndef MyAppVersion
  #define MyAppVersion "0.1.0"
#endif

#define MyAppName "FurinaNCM"
#define MyAppPublisher "kong-shou"
#define MyAppExeName "furina-ncm.exe"
#define RunRegKey "Software\Microsoft\Windows\CurrentVersion\Run"
#define RunRegValue "FurinaNCM"

[Setup]
AppId={{9F4C2E7B-5A18-4D63-8B29-3E71C6F04A12}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=out
OutputBaseFilename=FurinaNCM-Setup-{#MyAppVersion}-x64
SetupIconFile=..\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
DisableWelcomePage=no
DisableDirPage=no
DisableProgramGroupPage=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式 / Create a desktop shortcut"
Name: "autostart"; Description: "开机自动启动 FurinaNCM / Start FurinaNCM automatically with Windows"; Flags: unchecked

[Files]
Source: "..\src-tauri\target\release\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\src-tauri\libs\libmpv-2.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\DELIVERY.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Comment: "FurinaNCM 网易云音乐桌面客户端"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon; Comment: "FurinaNCM 网易云音乐桌面客户端"

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "立即启动 FurinaNCM / Launch FurinaNCM now"; Flags: nowait postinstall skipifsilent

[Code]
const
  UninstallRegKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{9F4C2E7B-5A18-4D63-8B29-3E71C6F04A12}_is1';

var
  PrevRunExePath: string;
  PrevInstallDir: string;
  HadPrevAutostart: Boolean;
  HasAppDataSession: Boolean;
  HasAppDataDb: Boolean;
  PortableDataDir: string;

function IsChineseUI(): Boolean;
begin
  Result := (GetUILanguage() and $3FF) = $04;
end;

function StripSurroundingQuotes(const S: string): string;
var
  T: string;
begin
  T := Trim(S);
  if (Length(T) >= 2) and (T[1] = '"') and (T[Length(T)] = '"') then
    Result := Copy(T, 2, Length(T) - 2)
  else
    Result := T;
end;

function GetAppDataDir(): string;
begin
  Result := ExpandConstant('{userappdata}\FurinaNCM');
end;

procedure StopRunningFurinaNCM();
var
  ResultCode: Integer;
begin
  Exec(
    ExpandConstant('{sys}\taskkill.exe'),
    '/IM {#MyAppExeName} /T /F',
    '',
    SW_HIDE,
    ewWaitUntilTerminated,
    ResultCode
  );
  Sleep(450);
end;

function HasSessionOrDb(const Dir: string): Boolean;
begin
  Result := FileExists(AddBackslash(Dir) + 'session.enc') or
            FileExists(AddBackslash(Dir) + 'furina.db');
end;

procedure CopyDirContentsIfMissing(const SrcDir, DstDir: string);
var
  FindRec: TFindRec;
  SrcPath, DstPath: string;
begin
  if not DirExists(SrcDir) then
    Exit;
  ForceDirectories(DstDir);
  if FindFirst(AddBackslash(SrcDir) + '*', FindRec) then
  begin
    try
      repeat
        if (FindRec.Name <> '.') and (FindRec.Name <> '..') then
        begin
          SrcPath := AddBackslash(SrcDir) + FindRec.Name;
          DstPath := AddBackslash(DstDir) + FindRec.Name;
          if (FindRec.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
            CopyDirContentsIfMissing(SrcPath, DstPath)
          else if not FileExists(DstPath) then
            CopyFile(SrcPath, DstPath, False);
        end;
      until not FindNext(FindRec);
    finally
      FindClose(FindRec);
    end;
  end;
end;

procedure DetectExistingEnvironment();
var
  RawRunVal: string;
  AppDataDir: string;
  CandidateDir: string;
  PrevDir: string;
begin
  PrevRunExePath := '';
  PrevInstallDir := '';
  HadPrevAutostart := False;
  HasAppDataSession := False;
  HasAppDataDb := False;
  PortableDataDir := '';

  if not RegQueryStringValue(HKEY_CURRENT_USER, UninstallRegKey, 'InstallLocation', PrevInstallDir) then
    RegQueryStringValue(HKEY_LOCAL_MACHINE, UninstallRegKey, 'InstallLocation', PrevInstallDir);
  PrevInstallDir := RemoveBackslashUnlessRoot(Trim(PrevInstallDir));

  if RegQueryStringValue(HKEY_CURRENT_USER, '{#RunRegKey}', '{#RunRegValue}', RawRunVal) then
  begin
    PrevRunExePath := StripSurroundingQuotes(RawRunVal);
    HadPrevAutostart := PrevRunExePath <> '';
  end;

  AppDataDir := GetAppDataDir();
  HasAppDataSession := FileExists(AddBackslash(AppDataDir) + 'session.enc');
  HasAppDataDb := FileExists(AddBackslash(AppDataDir) + 'furina.db');

  { Detect legacy/portable .furina-ncm data folder if %APPDATA%\FurinaNCM has no session yet }
  if not HasAppDataSession then
  begin
    if PrevRunExePath <> '' then
    begin
      PrevDir := ExtractFileDir(PrevRunExePath);
      CandidateDir := AddBackslash(PrevDir) + '.furina-ncm';
      if HasSessionOrDb(CandidateDir) then
        PortableDataDir := CandidateDir;
    end;
    if (PortableDataDir = '') then
    begin
      CandidateDir := ExpandConstant('{src}\.furina-ncm');
      if HasSessionOrDb(CandidateDir) then
        PortableDataDir := CandidateDir;
    end;
    if (PortableDataDir = '') then
    begin
      CandidateDir := ExpandConstant('{src}\FurinaNCM-data');
      if HasSessionOrDb(CandidateDir) then
        PortableDataDir := CandidateDir;
    end;
  end;
end;

function InitializeSetup(): Boolean;
begin
  DetectExistingEnvironment();
  Result := True;
end;

procedure InitializeWizard();
begin
  { Preserve existing autostart preference (task index 1 = autostart) }
  if WizardForm.TasksList.Items.Count > 1 then
    WizardForm.TasksList.Checked[1] := HadPrevAutostart;
end;

function UpdateReadyMemo(
  Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: string
): string;
var
  S: string;
  MigrationInfo: string;
  TargetExe: string;
begin
  S := '';
  if MemoDirInfo <> '' then
    S := S + MemoDirInfo + NewLine + NewLine;
  if MemoTasksInfo <> '' then
    S := S + MemoTasksInfo + NewLine + NewLine;

  TargetExe := ExpandConstant('{app}\{#MyAppExeName}');
  MigrationInfo := '';

  if HasAppDataSession or HasAppDataDb then
  begin
    if IsChineseUI() then
      MigrationInfo := MigrationInfo + Space + '• 已检测到现有网易云登录状态 (session.enc)、曲库与播放记忆 (%APPDATA%\FurinaNCM)，安装后将原样无损保留' + NewLine
    else
      MigrationInfo := MigrationInfo + Space + '- Existing NetEase login session (session.enc), library & playback memory (%APPDATA%\FurinaNCM) will be preserved intact' + NewLine;
  end
  else if PortableDataDir <> '' then
  begin
    if IsChineseUI() then
      MigrationInfo := MigrationInfo + Space + '• 将自动迁移便携登录状态与数据至 %APPDATA%\FurinaNCM' + NewLine
    else
      MigrationInfo := MigrationInfo + Space + '- Portable login session & data will be migrated to %APPDATA%\FurinaNCM' + NewLine;
  end;

  if HadPrevAutostart and (CompareText(PrevRunExePath, TargetExe) <> 0) then
  begin
    if IsChineseUI() then
      MigrationInfo := MigrationInfo + Space + '• 开机自启路径将自动更新至新安装目录' + NewLine
    else
      MigrationInfo := MigrationInfo + Space + '- Startup registry entry will be updated to the new install path' + NewLine;
  end;

  if MigrationInfo <> '' then
  begin
    if IsChineseUI() then
      S := S + '登录状态与数据迁移:' + NewLine + MigrationInfo
    else
      S := S + 'Login Session & Data Migration:' + NewLine + MigrationInfo;
  end;

  Result := S;
end;

function PrepareToInstall(var NeedsRestart: Boolean): string;
begin
  StopRunningFurinaNCM();
  Result := '';
end;

procedure CleanupMovedInstallDir(const NewDir: string);
var
  OldDir: string;
begin
  OldDir := RemoveBackslashUnlessRoot(Trim(PrevInstallDir));
  if (OldDir = '') or (CompareText(OldDir, RemoveBackslashUnlessRoot(Trim(NewDir))) = 0) then
    Exit;
  if not DirExists(OldDir) then
    Exit;

  DeleteFile(AddBackslash(OldDir) + '{#MyAppExeName}');
  DeleteFile(AddBackslash(OldDir) + 'libmpv-2.dll');
  DeleteFile(AddBackslash(OldDir) + 'README.md');
  DeleteFile(AddBackslash(OldDir) + 'DELIVERY.md');
  DeleteFile(AddBackslash(OldDir) + 'unins000.exe');
  DeleteFile(AddBackslash(OldDir) + 'unins000.dat');
  RemoveDir(OldDir);
end;

procedure MigrateSessionAndAutostart();
var
  AppDataDir: string;
  InstalledDir: string;
  InstalledExe: string;
begin
  AppDataDir := GetAppDataDir();
  InstalledDir := ExpandConstant('{app}');
  InstalledExe := AddBackslash(InstalledDir) + '{#MyAppExeName}';

  ForceDirectories(AppDataDir);

  { 1. Migrate portable session/db/covers if present and not already in %APPDATA%\FurinaNCM }
  if (PortableDataDir <> '') and DirExists(PortableDataDir) then
    CopyDirContentsIfMissing(PortableDataDir, AppDataDir);

  { 2. Apply or clean up HKCU Run autostart entry }
  if WizardIsTaskSelected('autostart') then
  begin
    RegWriteStringValue(
      HKEY_CURRENT_USER,
      '{#RunRegKey}',
      '{#RunRegValue}',
      '"' + InstalledExe + '"'
    );
  end
  else if HadPrevAutostart then
  begin
    RegDeleteValue(HKEY_CURRENT_USER, '{#RunRegKey}', '{#RunRegValue}');
  end;

  { 3. Clean up previous install directory when relocating }
  CleanupMovedInstallDir(InstalledDir);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    MigrateSessionAndAutostart();
end;

function InitializeUninstall(): Boolean;
begin
  StopRunningFurinaNCM();
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDataDir: string;
  PromptText: string;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    RegDeleteValue(HKEY_CURRENT_USER, '{#RunRegKey}', '{#RunRegValue}');

    AppDataDir := GetAppDataDir();
    if DirExists(AppDataDir) and (not UninstallSilent) then
    begin
      if IsChineseUI() then
        PromptText := '是否同时删除 FurinaNCM 的登录状态、播放记忆、设置与封面缓存？' + #13#10 +
                      '(' + AppDataDir + ')' + #13#10#13#10 +
                      '选择「否」将保留您的账号登录状态与播放记录，以便日后重新安装时无缝恢复。'
      else
        PromptText := 'Do you also want to delete FurinaNCM login session, playback memory, settings, and cover cache?' + #13#10 +
                      '(' + AppDataDir + ')' + #13#10#13#10 +
                      'Choose "No" to keep your login session and playback history for seamless restoration on future installs.';

      if MsgBox(PromptText, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
        DelTree(AppDataDir, True, True, True);
    end;
  end;
end;
