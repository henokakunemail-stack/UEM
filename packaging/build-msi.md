# Building the MSI

## Status on this machine, 2026-10-01

**WiX Toolset is NOT installed here.** The checks run were:

```
Get-ChildItem 'C:\Program Files (x86)' -Directory | Where-Object Name -like 'WiX*'
Get-Command candle.exe, light.exe
Get-ItemProperty HKLM:\...\Uninstall\* | Where-Object DisplayName -like '*WiX*'
```

All three returned nothing: no `C:\Program Files (x86)\WiX Toolset v3.x`
directory, `candle.exe` and `light.exe` are not on `PATH`, and there is no WiX
entry in either Uninstall hive.

**Therefore the MSI in this folder has not been compiled and no `.msi` is
shipped.** `uem-agent.wxs` is verified as well-formed XML only (see
"Verification" below). Everything in this file is the procedure, not a report of
a build that happened. Do not treat any output path below as proof the package
builds until you have run it yourself.

Node.js **is** present: `C:\Program Files\nodejs\node.exe`, version `v24.20.0`,
which satisfies `engines.node >= 22`. The C# compiler is present in-box at
`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`, and the service host
**has** been compiled successfully with it (exit code 0, 10752 bytes).

## 1. Install WiX Toolset v3

WiX **v3**, not v4 or v5. `uem-agent.wxs` uses the v3 schema and the v3
toolchain; v4+ changed the authoring model and will not compile this source.

- GitHub releases: <https://github.com/wixtoolset/wix3/releases>
- v3.11.2 is the last v3 release and is what these paths assume.
- Install to the default `C:\Program Files (x86)\WiX Toolset v3.11\bin\`.

Do not install WiX v4/v5 alongside and expect `candle`/`light` to come from it;
they were removed in v4.

## 2. Compile the service host

Required for both MSI and script mode. From `packaging\`:

```
csc /nologo /target:exe /platform:x64 /optimize+ ^
    /out:UemAgentService.exe svc-host\UemAgentService.cs
```

`/platform:x64` is not optional. The service is registered 64-bit and a 32-bit
host next to a 64-bit `node.exe` is a needless failure mode.

Verify:

```
dumpbin /headers UemAgentService.exe | findstr /i machine
```

expect `8664 machine (x64)`.

## 3. Stage the payload

`uem-agent.wxs` references two files **relative to the directory you run
`candle` from**, with no `SourceDir` variable:

```
packaging\UemAgentService.exe
packaging\agent.mjs
```

`agent.mjs` is not in `packaging\`, so copy it:

```
copy ..\agent\agent.mjs .
```

Now `packaging\` contains `uem-agent.wxs`, `UemAgentService.exe` and `agent.mjs`.

## 4. Compile

From `packaging\`:

```
candle.exe -nologo -arch x64 -ext WixUtilExtension -ext WixFirewallExtension ^
    -out obj\uem-agent.wixobj uem-agent.wxs

light.exe -nologo -ext WixUtilExtension -ext WixFirewallExtension ^
    -out uem-agent.msi obj\uem-agent.wixobj
```

Full paths, if `candle`/`light` are not on `PATH`:

```
"C:\Program Files (x86)\WiX Toolset v3.11\bin\candle.exe" -nologo -arch x64 -out obj\uem-agent.wixobj uem-agent.wxs
"C:\Program Files (x86)\WiX Toolset v3.11\bin\light.exe"  -nologo -out uem-agent.msi obj\uem-agent.wixobj
```

The `-ext` switches are **not needed** for this source and are left off the
second command deliberately: `uem-agent.wxs` declares no `util:` or `firewall:`
elements, and passing an extension the source never uses is noise. If you add a
`<util:CloseApplication>` or a firewall rule later, add the matching `-ext` here.

### Notes on the compile flags

- `-arch x64` matches `Package/@InstallScope="perMachine"` and the
  `VersionNT64` condition. Building an x86 MSI against a 64-bit-only package is
  the usual cause of a "this package is not supported by this processor type"
  failure on install.
- `obj\` must exist: `mkdir obj` if it does not.
- `-ext WixUtilExtension` is only required if you add `util:` elements.

## 5. Expected warnings

These are expected and not errors:

| Warning | Reason |
|---|---|
| `ICE61: ...` | Cosmetic. |
| `not a valid Win32 module type, ignoring` | Harmless for this package. |
| `WIX0142` on `ServiceInstall` | Appears with certain `Account`/`Type` combinations; verify the service still starts before investigating. |

An ICE error about `LaunchCondition` referencing an undefined property **is** a
real problem and means the `SetProperty` chain above it did not fire.

## 6. Verify the produced MSI

Do not ship on "it compiled". Check the actual package.

Install scope and architecture:

```
msiexec /a uem-agent.msi /q TARGETDIR=C:\temp\uemadmin
msiinfo /db uem-agent.msi
```

Or with PowerShell's built-in Windows Installer COM, no third-party tools:

```powershell
$wi = New-Object -ComObject WindowsInstaller.Installer
$db = $wi.GetType().InvokeMember('OpenDatabase','InvokeMethod',$null,$wi,@('uem-agent.msi',0))
function Q($sql) {
  $v = $db.GetType().InvokeMember('OpenView','InvokeMethod',$null,$db,@($sql))
  $v.GetType().InvokeMember('Execute','InvokeMethod',$null,$v,$null)
  $out = @()
  while ($true) {
    $r = $v.GetType().InvokeMember('Fetch','InvokeMethod',$null,$v,$null)
    if (-not $r) { break }
    $out += $r.GetType().InvokeMember('StringData','GetProperty',$null,$r,@(1))
  }
  $out
}
Q "SELECT Property,Value FROM Property" | Where-Object { $_ -match 'UpgradeCode|ProductVersion|ProductName' }
```

Expect `UpgradeCode` to be `fddd79bf-de52-496d-a20b-19875f9f5c88` and
`ProductVersion` to be `0.2.0`. A missing `UpgradeCode` means `MajorUpgrade` will
never fire and upgrades will install side by side.

The service table, which is the thing that actually matters:

```powershell
Q "SELECT Name,ServiceType,StartType,ErrorControl FROM ServiceInstall"
```

Expect `UEMAgent`, `ownProcess` (16), `auto` (2), `normal` (1).

### Test on a throwaway VM, not on a workstation

```
msiexec /i uem-agent.msi SERVERURL="https://uem.example.com" ENROLLMENTTOKEN="<token>" /qn /l*v C:\temp\install.log
sc query UEMAgent
type "%ProgramData%\UEM\logs\agent.log"
```

`agent.log` must show `node version ok`, then `agent started`, then the agent's
own `{"msg":"enrolled","computerId":N}` line. A service that reports `Running`
with no `agent started` line means the host started but `node` did not.

Negative tests worth running once:

```
msiexec /i uem-agent.msi /qn                       REM must fail: no SERVERURL
msiexec /i uem-agent.msi SERVERURL="https://x" ENROLLMENTTOKEN="y" /qn  REM must fail: no node.exe present
```

## 7. Full build from clean

```
cd packaging
mkdir obj 2>nul

REM service host
csc /nologo /target:exe /platform:x64 /optimize+ /out:UemAgentService.exe svc-host\UemAgentService.cs || exit /b 1

REM payload
copy /y ..\agent\agent.mjs . || exit /b 1

REM MSI
call "C:\Program Files (x86)\WiX Toolset v3.11\bin\candle.exe" -nologo -arch x64 -out obj\uem-agent.wixobj uem-agent.wxs || exit /b 1
call "C:\Program Files (x86)\WiX Toolset v3.11\bin\light.exe"  -nologo -out uem-agent.msi obj\uem-agent.wixobj || exit /b 1

echo built uem-agent.msi
```

## If you would rather not install WiX

`uem-agent.wxs` is not the only path. `install-agent.ps1 -Mode script` needs no
MSI at all, uses `sc.exe` directly, and is what the GPO deployment in
`gpo\README-GPO.md` uses. That path is fully functional today with no build step
beyond the service host.

An MSI earns its place when you want Windows Installer's inventory: it shows up
in Programs and Features, participates in `Get-Package`, and uninstalls cleanly
with the service. A GPO deployment script does not need any of that.
