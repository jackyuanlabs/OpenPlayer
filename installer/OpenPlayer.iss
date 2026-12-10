; OpenPlayer installer (Inno Setup 6). Build with scripts\package.ps1, which stages the files and
; passes AppVersion, StageDir and VCRedistMinMinor.
;
; Installs to Program Files\OpenPlayer, keeps its data in %ProgramData%\OpenPlayer (manager.json,
; database, certificates, logs), registers the Windows service "OpenPlayer" and, optionally, the
; Windows Firewall rules that let other computers on the network use it.
;
; Silent install: OpenPlayer-x.y.z-x64-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /PORT=8443
;                 /ADMINPASSWORDFILE=<file holding the password> [/TASKS="firewall,firewall\public"]
; (/ADMINPASSWORD=<password> also works, but Setup writes its command line to the /LOG file and the
; command line is visible to other processes; the file is read and left in place.)

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef StageDir
  #define StageDir "..\build\package\OpenPlayer"
#endif
#ifndef VCRedistMinMinor
  #define VCRedistMinMinor "51"
#endif

[Setup]
AppId={{6E7B8C51-4A0D-4C55-9C3B-2F1E9A0B7D42}
AppName=OpenPlayer
AppVersion={#AppVersion}
AppVerName=OpenPlayer {#AppVersion}
AppPublisher=OpenPlayer
VersionInfoVersion={#AppVersion}
DefaultDirName={autopf}\OpenPlayer
DisableProgramGroupPage=yes
DisableDirPage=auto
LicenseFile={#StageDir}\LICENSE.txt
OutputDir=..\build\installer
OutputBaseFilename=OpenPlayer-{#AppVersion}-x64-setup
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
MinVersion=10.0.17763
Compression=lzma2/ultra64
SolidCompression=yes
LZMANumBlockThreads=4
; Compress in islzma64.exe: ultra64 with 4 block threads needs more memory than the 32-bit compiler has.
LZMAUseSeparateProcess=yes
WizardStyle=modern
UninstallDisplayName=OpenPlayer
UninstallDisplayIcon={app}\OpenPlayerManager.exe
; The service is stopped by PrepareToInstall; Restart Manager would only ask about it.
CloseApplications=no
RestartApplications=no

[Tasks]
; checkablealone: without it Inno unchecks a parent task whose children are all unchecked.
Name: firewall; Description: "Allow other computers on the network to open OpenPlayer (Windows Firewall)"; Flags: checkablealone
Name: firewall\public; Description: "Also on networks marked as public"; Flags: unchecked dontinheritcheck

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Excludes: "vc_redist.x64.exe"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\vc_redist.x64.exe"; DestDir: "{tmp}"; Flags: deleteafterinstall; Check: VCRedistNeeded

[Icons]
Name: "{autoprograms}\OpenPlayer"; Filename: "{code:WebUrl}"; IconFilename: "{app}\OpenPlayerManager.exe"; Comment: "Open the OpenPlayer web interface"
Name: "{autoprograms}\OpenPlayer logs"; Filename: "{commonappdata}\OpenPlayer\logs"

[Run]
Filename: "{tmp}\vc_redist.x64.exe"; Parameters: "/install /quiet /norestart"; StatusMsg: "Installing the Microsoft Visual C++ runtime..."; Flags: waituntilterminated; Check: VCRedistNeeded
Filename: "{code:WebUrl}"; Description: "Open OpenPlayer in the web browser"; Flags: postinstall shellexec nowait skipifsilent

[UninstallRun]
Filename: "{app}\OpenPlayerService.exe"; Parameters: "uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveService"
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""OpenPlayer"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveFirewall"

[Code]
const
  DefaultPort = 8443;
  MinPasswordLength = 10;

var
  SettingsPage: TInputQueryWizardPage;
  Upgrade: Boolean;       // manager.json from an earlier installation exists: keep it
  HasUsers: Boolean;      // the database exists: no administrator needs to be created
  ChosenPort: Integer;

function DataDir(): String;
begin
  Result := ExpandConstant('{commonappdata}\OpenPlayer');
end;

function ConfigFile(): String;
begin
  Result := DataDir() + '\manager.json';
end;

// Port of an existing manager.json ("port": 1234), or the default.
function ReadConfiguredPort(): Integer;
var
  Text: AnsiString;
  S: String;
  P, I: Integer;
begin
  Result := DefaultPort;
  if not LoadStringFromFile(ConfigFile(), Text) then Exit;
  S := String(Text);
  P := Pos('"port"', S);
  if P = 0 then Exit;
  S := Copy(S, P + 6, 40);
  I := 1;
  while (I <= Length(S)) and ((S[I] < '0') or (S[I] > '9')) do I := I + 1;
  P := I;
  while (I <= Length(S)) and (S[I] >= '0') and (S[I] <= '9') do I := I + 1;
  Result := StrToIntDef(Copy(S, P, I - P), DefaultPort);
end;

function WebUrl(Param: String): String;
begin
  Result := 'https://localhost:' + IntToStr(ChosenPort) + '/';
end;

function VCRedistNeeded(): Boolean;
var
  Installed, Major, Minor: Cardinal;
begin
  Result := True;
  if RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', Installed) and (Installed = 1) and
     RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Major', Major) and
     RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Minor', Minor) then
    Result := (Major < 14) or ((Major = 14) and (Minor < {#VCRedistMinMinor}));
end;

// /ADMINPASSWORDFILE=<path> (first line, UTF-8 without BOM) or /ADMINPASSWORD=<password>.
function PasswordParam(): String;
var
  FileName: String;
  Text: AnsiString;
  P: Integer;
begin
  Result := ExpandConstant('{param:ADMINPASSWORD|}');
  FileName := ExpandConstant('{param:ADMINPASSWORDFILE|}');
  if (FileName = '') or not LoadStringFromFile(FileName, Text) then Exit;
  Result := UTF8Decode(Text);
  if (Length(Result) > 0) and (Ord(Result[1]) = $FEFF) then Delete(Result, 1, 1);
  P := Pos(#13, Result); if P > 0 then Result := Copy(Result, 1, P - 1);
  P := Pos(#10, Result); if P > 0 then Result := Copy(Result, 1, P - 1);
end;

procedure InitializeWizard();
begin
  Upgrade := FileExists(ConfigFile());
  HasUsers := FileExists(DataDir() + '\openplayer.db');
  ChosenPort := ReadConfiguredPort();

  SettingsPage := CreateInputQueryPage(wpSelectTasks, 'OpenPlayer settings',
    'Web interface port and administrator account',
    'Browsers open OpenPlayer at https://<this computer>:<port>. Sign in as "admin" with the password below; ' +
    'more users can be added in the web interface.');
  SettingsPage.Add('HTTPS port:', False);
  SettingsPage.Add('Password for the user "admin" (at least 10 characters):', True);
  SettingsPage.Add('Repeat the password:', True);
  SettingsPage.Values[0] := ExpandConstant('{param:PORT|' + IntToStr(ChosenPort) + '}');
  SettingsPage.Values[1] := PasswordParam();
  SettingsPage.Values[2] := SettingsPage.Values[1];
end;

// An upgrade keeps manager.json and the users: nothing to ask.
function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = SettingsPage.ID) and Upgrade and HasUsers;
end;

function ValidateSettings(var Error: String): Boolean;
var
  Port: Integer;
begin
  Result := False;
  Port := StrToIntDef(Trim(SettingsPage.Values[0]), -1);
  if (Port < 1) or (Port > 65535) then begin
    Error := 'Enter a port number between 1 and 65535.';
    Exit;
  end;
  if not HasUsers then begin
    if Length(SettingsPage.Values[1]) < MinPasswordLength then begin
      Error := 'The administrator password must have at least ' + IntToStr(MinPasswordLength) + ' characters.';
      Exit;
    end;
    if SettingsPage.Values[1] <> SettingsPage.Values[2] then begin
      Error := 'The passwords do not match.';
      Exit;
    end;
  end;
  ChosenPort := Port;
  Result := True;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Error: String;
begin
  Result := True;
  if CurPageID = SettingsPage.ID then begin
    Result := ValidateSettings(Error);
    if not Result then MsgBox(Error, mbError, MB_OK);
  end;
end;

// Silent installs never show the page: validate its values before anything is installed.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Error: String;
begin
  Result := '';
  if not (Upgrade and HasUsers) and not ValidateSettings(Error) then begin
    Result := Error;
    Exit;
  end;
  // Upgrade: stop the running service (and with it every render process) so its files can be replaced.
  if FileExists(ExpandConstant('{app}\OpenPlayerService.exe')) then
    Exec(ExpandConstant('{app}\OpenPlayerService.exe'), 'stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

function RunHidden(const FileName, Params, Status: String): Integer;
begin
  WizardForm.StatusLabel.Caption := Status;
  if not Exec(FileName, Params, ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Result) then Result := -1;
  Log(Format('%s %s -> %d', [FileName, Params, Result]));
end;

procedure WriteConfig();
var
  Lines: TArrayOfString;
begin
  // webDist / protoDir / render.path default to the folders next to OpenPlayerManager.exe.
  SetArrayLength(Lines, 6);
  Lines[0] := '{';
  Lines[1] := '  // OpenPlayerManager configuration, written by the installer. Restart the OpenPlayer service after a change.';
  Lines[2] := '  "http": { "host": "0.0.0.0", "port": ' + IntToStr(ChosenPort) + ' },';
  Lines[3] := '  "dataDir": ".",';
  Lines[4] := '  "render": { "logDir": "logs", "logLevel": "info" }';
  Lines[5] := '}';
  SaveStringsToUTF8File(ConfigFile(), Lines, False);
end;

procedure CreateAdministrator();
var
  PasswordFile: String;
  Lines: TArrayOfString;
begin
  // Through a file in setup's private temp folder, never on a command line; the manager deletes it.
  PasswordFile := ExpandConstant('{tmp}\admin-password.txt');
  SetArrayLength(Lines, 1);
  Lines[0] := SettingsPage.Values[1];
  SaveStringsToUTF8File(PasswordFile, Lines, False);
  if RunHidden(ExpandConstant('{app}\OpenPlayerManager.exe'),
       'create-admin --username admin --password-file "' + PasswordFile + '" --config "' + ConfigFile() + '"',
       'Creating the administrator account...') <> 0 then
    MsgBox('The administrator account could not be created. Run "OpenPlayerManager.exe create-admin --username admin" ' +
           'as administrator in ' + ExpandConstant('{app}') + '.', mbError, MB_OK);
  DeleteFile(PasswordFile);
end;

procedure AddFirewallRules();
var
  Profiles: String;
begin
  if WizardIsTaskSelected('firewall\public') then Profiles := 'any' else Profiles := 'domain,private';
  RunHidden(ExpandConstant('{sys}\netsh.exe'), 'advfirewall firewall delete rule name="OpenPlayer"', 'Configuring Windows Firewall...');
  // Web interface (HTTPS + WebSocket).
  RunHidden(ExpandConstant('{sys}\netsh.exe'),
    'advfirewall firewall add rule name="OpenPlayer" dir=in action=allow protocol=TCP profile=' + Profiles +
    ' program="' + ExpandConstant('{app}\OpenPlayerManager.exe') + '" description="OpenPlayer web interface"',
    'Configuring Windows Firewall...');
  // Video to browsers (WebRTC) and incoming SRT / UDP sources: any UDP port of the render processes,
  // so changing the ports in Settings needs no new rule.
  RunHidden(ExpandConstant('{sys}\netsh.exe'),
    'advfirewall firewall add rule name="OpenPlayer" dir=in action=allow protocol=UDP profile=' + Profiles +
    ' program="' + ExpandConstant('{app}\OpenPlayerRender.exe') + '" description="OpenPlayer video (WebRTC) and SRT/UDP sources"',
    'Configuring Windows Firewall...');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Data: String;
begin
  if CurStep <> ssPostInstall then Exit;
  Data := DataDir();
  ForceDirectories(Data + '\logs');
  // The database holds password hashes and the key that encrypts stream passphrases: only SYSTEM
  // (the service) and administrators may read the data folder.
  RunHidden(ExpandConstant('{sys}\icacls.exe'),
    '"' + Data + '" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F', 'Securing the data folder...');

  if not Upgrade then WriteConfig();

  // Build the GStreamer plugin registry now, so the first player process starts quickly.
  RunHidden(ExpandConstant('{app}\OpenPlayerRender.exe'), '--warmup --engine gstreamer --data-dir "' + Data + '"',
    'Preparing the media engines (this can take a minute)...');

  if not HasUsers then CreateAdministrator();

  if WizardIsTaskSelected('firewall') then AddFirewallRules()
  else RunHidden(ExpandConstant('{sys}\netsh.exe'), 'advfirewall firewall delete rule name="OpenPlayer"', 'Configuring Windows Firewall...');

  if RunHidden(ExpandConstant('{app}\OpenPlayerService.exe'), 'install --start', 'Starting the OpenPlayer service...') <> 0 then
    MsgBox('The OpenPlayer service could not be started. See ' + Data + '\logs\manager.log.', mbError, MB_OK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  if not DirExists(DataDir()) then Exit;
  if UninstallSilent() then Exit;  // silent uninstall keeps the data (reinstall / upgrade scripts)
  if MsgBox('Also delete the OpenPlayer data: live sources, settings, users, certificates and logs?' + #13#10#13#10 +
            DataDir(), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
    DelTree(DataDir(), True, True, True);
end;
