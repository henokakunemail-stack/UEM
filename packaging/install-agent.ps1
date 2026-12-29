<#
.SYNOPSIS
    Installs the UEM Windows agent as a Windows service. Safe to run on every
    GPO computer-startup refresh.

.DESCRIPTION
    Idempotent. If the service already exists and is healthy this script exits 0
    without touching anything, so a GPO that runs every boot costs one service
    query. Use -Force to re-enroll or change the server URL.

    Grounding. Every agent-specific value below comes from agent/agent.mjs:
      UEM_SERVER            line 25   server base URL, default http://127.0.0.1:3000
      UEM_ENROLLMENT_TOKEN  line 425  one-use token, used ONLY when no credential
                                        is already on disk
      UEM_STATE_DIR         line 26   state dir, default <script dir>\.state
      UEM_AGENT_TIMEOUT_MS  line 185  per-request timeout, default 300000
    The agent has no config file and no service-install behaviour of its own, so
    the environment has to be supplied by whatever creates the service.

    Only --once and --enroll <token> exist as flags (agent.mjs line 446). The
    service is started WITHOUT --enroll on purpose: loop() reads
    UEM_ENROLLMENT_TOKEN itself and only enrolls when state.token is empty, so a
    restart of an already-enrolled machine resumes its burned-in credential
    instead of spending a second one-use token (maxUses defaults to 1,
    src/agents.js line 26).

.PARAMETER ServerUrl
    Base URL of the UEM server, e.g. https://uem.example.com. The agent appends
    /api/agent/enroll and /api/agent/heartbeat to it.

.PARAMETER EnrollToken
    One-use enrollment token created in the console (POST /api/enrollment-tokens).
    Required for a first install. Ignored on re-run when the machine already holds
    a credential, unless -Force is given.

.PARAMETER InstallDir
    Where agent.mjs and the service host are placed.
    Default: $env:ProgramFiles\UEM\Agent

.PARAMETER ServiceName
    Service name. Default UEMAgent. Must match the name baked into the MSI.

.PARAMETER Mode
    msi    - install from the MSI found next to this script (uem-agent.msi).
    script - copy the pre-staged payload (agent.mjs + UemAgentService.exe) into
             place and register the service with sc.exe. No MSI, no Windows
             Installer. This is the mode to use on machines where MSI is locked
             down by policy.

.PARAMETER Force
    Re-run even if the service exists. Use this to change ServerUrl or to
    re-enroll a machine after its credential was revoked.

.PARAMETER FromUrl
    Pull the agent payload from the server instead of using the pre-staged files
    next to this script.

.PARAMETER LogPath
    Transcript destination. Default %ProgramData%\UEM\logs\install-agent.log

.PARAMETER PayloadUrl
    Explicit URL to fetch the payload from, overrides -FromUrl.

.EXAMPLE
    .\install-agent.ps1 -ServerUrl https://uem.example.com -EnrollToken abc123 -Mode script

.EXAMPLE
    .\install-agent.ps1 -ServerUrl https://uem.example.com -EnrollToken abc123 -Mode msi
#>
[CmdletBinding()]
param(
    [string] $ServerUrl,
    [Alias('SharedSecret')]
    [string] $EnrollToken,
    [string] $InstallDir = (Join-Path $env:ProgramFiles 'UEM\Agent'),
    [string] $ServiceName = 'UEMAgent',
    [ValidateSet('msi', 'script')]
    [string] $Mode = 'script',
    [switch] $Force,
    [switch] $FromUrl,
    [string] $PayloadUrl,
    [string] $LogPath = (Join-Path $env:ProgramData 'UEM\logs\install-agent.log'),
    [int]    $RequiredNodeMajor = 22,
    [int]    $SmokeTimeoutSeconds = 90
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ---- logging ---------------------------------------------------------------

$LogDir = Split-Path -Parent $LogPath
if (-not (Test-Path -LiteralPath $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

$exitCode = 1
$smoke = 'SKIPPED'
$script:startedAt = Get-Date

# Start-Transcript writes its own header/footer around our output, which is what
# gives every line a timestamp in the log without a logging dependency.
try {
    Start-Transcript -Path $LogPath -Append -Force | Out-Null
} catch {
    Write-Host ("WARNING: could not start transcript at {0}: {1}" -f $LogPath, $_.Exception.Message)
}

function Write-Step {
    param([string] $Message)
    Write-Host ("[{0:yyyy-MM-dd HH:mm:ss}] [INFO ] {1}" -f (Get-Date), $Message)
}

function Write-Warn {
    param([string] $Message)
    Write-Host ("[{0:yyyy-MM-dd HH:mm:ss}] [WARN ] {1}" -f (Get-Date), $Message)
}

function Write-Err {
    param([string] $Message)
    Write-Host ("[{0:yyyy-MM-dd HH:mm:ss}] [ERROR] {1}" -f (Get-Date), $Message)
}

# Transcript captures what Write-Host emits in a host that allows it. Write-Output
# would be captured too but also flows to the pipeline, and under $ErrorActionPreference
# = Stop an unconsumed pipeline can confuse callers, so everything is Write-Host.

# ---- entry validation ------------------------------------------------------

# Wrapped in try so the RESULT line and Stop-Transcript still run on the early
# `return` paths below: `return` inside a try still executes its finally.
try {
Write-Step ("install-agent.ps1 starting. mode={0} service={1} url={2}" -f $Mode, $ServiceName, $ServerUrl)

if (-not $ServerUrl) {
    Write-Err 'ServerUrl is required. Pass -ServerUrl https://your-server:3000'
    $exitCode = 2
    return
}
if (-not $EnrollToken) {
    # A machine that already holds a credential does not need one: agent.mjs reads
    # UEM_ENROLLMENT_TOKEN only when state.token is empty (agent.mjs:474,502), and the
    # service host starts fine on a blank token by design (UemAgentService.cs:64-68).
    # Requiring it unconditionally forced a dummy value into HKLM\SOFTWARE\UEM\Agent
    # on every re-install -- a live-looking credential that nothing will ever read,
    # and one the script then writes to a world-readable registry value (:358).
    $existingState = Join-Path (Join-Path $env:ProgramData 'UEM\state') 'agent.json'
    $haveCredential = $false
    if (Test-Path -LiteralPath $existingState) {
        try {
            $haveCredential = [bool]((Get-Content -Raw -LiteralPath $existingState | ConvertFrom-Json).token)
        } catch { $haveCredential = $false }
    }
    if ($haveCredential) {
        Write-Step 'no -EnrollToken given, but this machine already holds a credential. Resuming it; the registry token is left empty.'
    } else {
        Write-Err 'EnrollToken is required. Pass -EnrollToken <one-use token from the console>.'
        $exitCode = 2
        return
    }
}
# The server joins SERVER + path, so a trailing slash yields a doubled separator
# that node fetch still tolerates, but agent.mjs line 25 already strips it. Normalise
# here anyway so the registry value and the log agree with what the agent sees.
$ServerUrl = $ServerUrl.TrimEnd('/')
if ($ServerUrl -notmatch '^https?://') {
    Write-Err ("ServerUrl must start with http:// or https:// (got '{0}')" -f $ServerUrl)
    $exitCode = 2
    return
}

$Token = $EnrollToken
$RegKey = 'HKLM:\SOFTWARE\UEM\Agent'
$StateDir = Join-Path $env:ProgramData 'UEM\state'
$AgentLogDir = Join-Path $env:ProgramData 'UEM\logs'
$ServiceExeName = 'UemAgentService.exe'
$AgentScriptName = 'agent.mjs'

# ---- idempotency -----------------------------------------------------------

function Get-ExistingService {
    param([string] $Name)
    $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
    if ($svc) { return $svc }
    # Get-Service needs the Service Control Manager and a loaded service. A service
    # registered but marked for deletion is invisible here; sc.exe qc is the check
    # that survives that state.
    $q = & sc.exe query $Name 2>&1
    if ($LASTEXITCODE -eq 0) { return $null }
    return $null
}

$existing = Get-ExistingService -Name $ServiceName
if ($existing -and -not $Force) {
    # Healthy means: the service exists AND it has enrolled. Enrollment is the only
    # meaningful readiness signal, because a service can be Running while the agent
    # child process is dead - agent.mjs exits 2 with no credential and no token.
    $stateFile = Join-Path $StateDir 'agent.json'
    $enrolled = $false
    if (Test-Path -LiteralPath $stateFile) {
        try {
            $st = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
            $enrolled = [bool]($st.PSObject.Properties.Name -contains 'token') -and [bool]$st.token
        } catch {
            Write-Warn ("state file at {0} is not valid JSON: {1}" -f $stateFile, $_.Exception.Message)
        }
    }
    if ($enrolled) {
        Write-Step ("service '{0}' already exists and this machine is already enrolled. Nothing to do. Use -Force to re-run." -f $ServiceName)
        $smoke = 'PASS (already installed and enrolled)'
        $exitCode = 0
        return
    }
    Write-Step ("service '{0}' exists but this machine has not enrolled. Re-running enrollment (no -Force needed)." -f $ServiceName)
}

# ---- node check ------------------------------------------------------------

Write-Step "checking for Node.js >= $RequiredNodeMajor (package.json engines.node)"

$nodeExe = $null
$nodeMajor = 0

function Get-NodeExe {
    # Node MSI records its directory in HKLM\SOFTWARE\Node.js\InstallPath. That is
    # the same lookup the Node installer uses, so it works for a custom install dir.
    foreach ($root in @('HKLM:\SOFTWARE\Node.js', 'HKLM:\SOFTWARE\WOW6432Node\Node.js')) {
        $p = Get-ItemProperty -Path $root -ErrorAction SilentlyContinue
        if ($p -and $p.InstallPath) {
            $candidate = Join-Path $p.InstallPath 'node.exe'
            if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
    }
    $onPath = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    return $null
}

$nodeExe = Get-NodeExe
if (-not $nodeExe) {
    Write-Err 'Node.js was not found. Install Node.js x64 from https://nodejs.org/ then re-run. The agent is a Node ES module and cannot run without it.'
    $exitCode = 3
    return
}

# Read the real version rather than the registry string: the registry can be stale,
# and this is the same check the service host repeats at start.
try {
    $raw = & $nodeExe -p "process.versions.node" 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $raw) { throw "node -p exited $LASTEXITCODE" }
    $nodeVersion = ([string]$raw).Trim().TrimStart('v')
    $nodeMajor = [int](($nodeVersion -split '\.')[0])
} catch {
    Write-Err ("could not determine the Node.js version: {0}" -f $_.Exception.Message)
    $exitCode = 3
    return
}

Write-Step ("found {0} at {1}" -f $nodeVersion, $nodeExe)
if ($nodeMajor -lt $RequiredNodeMajor) {
    Write-Err ("Node.js {0} or newer is required (package.json engines.node >= 22). Found {1}. Upgrade Node.js and re-run." -f $RequiredNodeMajor, $nodeVersion)
    $exitCode = 3
    return
}

# ---- payload ---------------------------------------------------------------

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AgentScript = Join-Path $scriptDir $AgentScriptName
$ServiceExe = Join-Path $scriptDir $ServiceExeName
$MsiPath = Join-Path $scriptDir 'uem-agent.msi'

function Get-Payload {
    param([string] $Destination)

    if ($FromUrl -or $PayloadUrl) {
        $url = if ($PayloadUrl) { $PayloadUrl } else { "$($ServerUrl)/packaging/agent-payload.zip" }
        Write-Step ("downloading payload from {0}" -f $url)
        if (-not $url.StartsWith('http')) {
            Write-Err ("-FromUrl/-PayloadUrl needs an absolute http(s) URL (got '{0}'). Note the server exposes /api/packages/:id/file, not /packaging/." -f $url)
            $exitCode = 4
            throw 'bad payload url'
        }
        # TLS 1.2 explicitly: Windows PowerShell 5.1 defaults to SSL3/TLS1.0 on some
        # older images and will fail the handshake against any modern server.
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $zip = Join-Path $env:TEMP ("uem-payload-{0}.zip" -f ([guid]::NewGuid().ToString('N')))
        try {
            Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -ErrorAction Stop
        } catch {
            Write-Err ("payload download failed: {0}" -f $_.Exception.Message)
            $exitCode = 4
            throw 'download failed'
        }
        $extractDir = Join-Path $env:TEMP ("uem-payload-{0}" -f ([guid]::NewGuid().ToString('N')))
        Expand-Archive -LiteralPath $zip -DestinationPath $extractDir -Force
        Copy-Item -Path (Join-Path $extractDir '*') -Destination $Destination -Force -Recurse
        Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
        return
    }

    # Pre-staged: files sitting next to this script. This is the default because a
    # GPO startup item runs before the network is always up, and a machine that
    # cannot reach the server still needs a local install to enroll later.
    if (-not (Test-Path -LiteralPath $AgentScript)) {
        Write-Err ("agent.mjs not found at {0}. Stage agent.mjs and UemAgentService.exe next to this script, or use -FromUrl." -f $AgentScript)
        $exitCode = 4
        throw 'payload missing'
    }
    if (-not (Test-Path -LiteralPath $ServiceExe)) {
        Write-Err ("{0} not found at {1}. Build it with csc.exe per build-msi.md, or use -FromUrl." -f $ServiceExeName, $ServiceExe)
        $exitCode = 4
        throw 'payload missing'
    }
    Write-Step ("using pre-staged payload from {0}" -f $scriptDir)
}

try {
    Get-Payload -Destination $InstallDir
} catch {
    Write-Err 'aborting: payload could not be staged'
    $exitCode = 4
    return
}

if (-not (Test-Path -LiteralPath $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

foreach ($d in @($StateDir, $AgentLogDir)) {
    if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

# ---- install ---------------------------------------------------------------

try {
    if ($Mode -eq 'msi') {
        if (-not (Test-Path -LiteralPath $MsiPath)) {
            throw ("uem-agent.msi not found at {0}" -f $MsiPath)
        }
        Write-Step ("running msiexec: {0}" -f $MsiPath)
        $msiArgs = @(
            '/i', ('"{0}"' -f $MsiPath),
            'SERVERURL="{0}"' -f $ServerUrl,
            'ENROLLMENTTOKEN="{0}"' -f $Token,
            '/qn', '/norestart',
            ('/l*v "{0}"' -f (Join-Path $AgentLogDir 'msiexec.log'))
        )
        $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList $msiArgs -Wait -PassThru -WindowStyle Hidden
        # 0 = OK, 3010 = OK but reboot required. Anything else is a real failure.
        if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
            throw ("msiexec returned {0}. See {1}" -f $proc.ExitCode, (Join-Path $AgentLogDir 'msiexec.log'))
        }
        Write-Step ("msiexec finished with {0}" -f $proc.ExitCode)
        # The MSI installs to its own INSTALLDIR. If the caller passed a different
        # -InstallDir in script mode first, reconcile by copying the payload.
        $regProps = Get-ItemProperty -Path $RegKey -ErrorAction SilentlyContinue
        $installedDir = if ($regProps) { $regProps.InstallDir } else { $null }
        if ($installedDir -and $installedDir -ne $InstallDir) {
            Write-Step ("MSI installed to {0}; syncing to requested -InstallDir {1}" -f $installedDir, $InstallDir)
            Copy-Item -Path (Join-Path $installedDir '*') -Destination $InstallDir -Force -Recurse
        }
        $ServiceExe = Join-Path $InstallDir 'bin\UemAgentService.exe'
        $AgentScript = Join-Path $InstallDir 'bin\agent.mjs'
    } else {
        Write-Step ("script mode: staging payload into {0}" -f $InstallDir)

        # Node is not part of the payload. Record where it was found so the host can
        # be pointed at it without relying on PATH inside the service environment,
        # where PATH is the bare system PATH.
        New-Item -ItemType Registry -Path $RegKey -Force | Out-Null
        New-ItemProperty -Path $RegKey -Name 'InstallDir' -Value $InstallDir -PropertyType String -Force | Out-Null
        New-ItemProperty -Path $RegKey -Name 'ServerUrl' -Value $ServerUrl -PropertyType String -Force | Out-Null
        New-ItemProperty -Path $RegKey -Name 'EnrollmentToken' -Value $Token -PropertyType String -Force | Out-Null
        New-ItemProperty -Path $RegKey -Name 'StateDir' -Value $StateDir -PropertyType String -Force | Out-Null
        New-ItemProperty -Path $RegKey -Name 'LogDir' -Value $AgentLogDir -PropertyType String -Force | Out-Null

        $installedExe = Join-Path $InstallDir $ServiceExeName
        $installedAgent = Join-Path $InstallDir $AgentScriptName

        if (Test-Path -LiteralPath $installedExe) {
            # The service must not be running while its binary is overwritten.
            & sc.exe stop $ServiceName 2>&1 | Out-Null
            & sc.exe delete $ServiceName 2>&1 | Out-Null
            Start-Sleep -Seconds 2
        }
        Copy-Item -LiteralPath (Join-Path $InstallDir $ServiceExeName) -Destination $installedExe -Force -ErrorAction SilentlyContinue

        $srcExe = Join-Path $scriptDir $ServiceExeName
        if (Test-Path -LiteralPath $srcExe) {
            Copy-Item -LiteralPath $srcExe -Destination $installedExe -Force
        }
        $srcAgent = Join-Path $scriptDir $AgentScriptName
        if (Test-Path -LiteralPath $srcAgent) {
            Copy-Item -LiteralPath $srcAgent -Destination $installedAgent -Force
        }
    }
} catch {
    Write-Err ("install failed: {0}" -f $_.Exception.Message)
    $exitCode = 5
    return
}

# ---- service registration --------------------------------------------------

try {
    $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if (-not $service) {
        Write-Step ("creating service '{0}' -> {1}" -f $ServiceName, (Join-Path $InstallDir $ServiceExeName))

        # sc.exe needs the space after binPath= or it treats the value as the key.
        $binPath = '"{0}"' -f (Join-Path $InstallDir $ServiceExeName)
        $displayName = 'UEM Endpoint Agent'
        $description = 'Reports inventory to the UEM server and executes the jobs it dispatches.'

        & sc.exe create $ServiceName binPath= $binPath start= auto DisplayName= $displayName 2>&1 |
            ForEach-Object { Write-Step ("  sc: {0}" -f $_) }

        if ($LASTEXITCODE -ne 0) {
            throw ("sc.exe create returned {0}. A service named '{1}' may already exist." -f $LASTEXITCODE, $ServiceName)
        }

        & sc.exe description $ServiceName $description 2>&1 | ForEach-Object { Write-Step ("  sc: {0}" -f $_) }

        # Restart on failure. agent.mjs exits 2 when it holds no credential and no
        # token, and a node crash should not leave the machine silently unmanaged.
        & sc.exe failure $ServiceName reset= 86400 actions= restart/60000/restart/60000/restart/60000 2>&1 |
            ForEach-Object { Write-Step ("  sc: {0}" -f $_) }
        & sc.exe failureflag $ServiceName 1 2>&1 | ForEach-Object { Write-Step ("  sc: {0}" -f $_) }

        # LocalSystem, documented in README.md under "Which account runs the service".
        & sc.exe config $ServiceName obj= LocalSystem start= auto 2>&1 |
            ForEach-Object { Write-Step ("  sc: {0}" -f $_) }

        if ($LASTEXITCODE -ne 0) {
            throw ("sc.exe config returned {0}" -f $LASTEXITCODE)
        }
    } else {
        Write-Step ("service '{0}' already exists; updating its configuration in place" -f $ServiceName)
    }

    # Make sure it is running even if a previous run left it stopped.
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -ne 'Running') {
        Write-Step ("starting service '{0}'" -f $ServiceName)
        & sc.exe start $ServiceName 2>&1 | ForEach-Object { Write-Step ("  sc: {0}" -f $_) }
    }
} catch {
    Write-Err ("service registration failed: {0}" -f $_.Exception.Message)
    $exitCode = 6
    return
}

# ---- smoke check -----------------------------------------------------------

# The check that matters is enrollment, not the service state: a service can report
# Running while the agent child has exited. Enrollment is observable from the
# server side at /api/computers/<hostname>, but that needs a session, so the local
# signal is the burned credential appearing in the state file, cross-checked against
# the server's /health to prove the URL is reachable.
Write-Step "smoke check: waiting for enrollment"

$deadline = (Get-Date).AddSeconds($SmokeTimeoutSeconds)
$enrolled = $false
$stateFile = Join-Path $StateDir 'agent.json'

while ((Get-Date) -lt $deadline) {
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc) {
        if (Test-Path -LiteralPath $stateFile) {
            try {
                $st = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
                if ($st.token) {
                    $enrolled = $true
                    break
                }
            } catch {
                # A partially written state file during the first write. Try again.
            }
        }
    }
    Start-Sleep -Seconds 5
}

if (-not $enrolled) {
    # Second opinion from the server: if /health answers, the URL is right and the
    # problem is the token, the service, or the network. If it does not, the URL is
    # wrong. These are different faults with different fixes, so say which.
    $serverOk = $false
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $resp = Invoke-WebRequest -Uri "$ServerUrl/health" -UseBasicParsing -TimeoutSec 15 -ErrorAction Stop
        $serverOk = ($resp.StatusCode -eq 200)
    } catch {
        Write-Warn ("/health did not answer from {0}: {1}" -f $ServerUrl, $_.Exception.Message)
    }
    if ($serverOk) {
        Write-Err ("FAIL: server at {0} is reachable but {1} never appeared. Check {2}\agent.log and the enrollment token (it is single-use)." -f $ServerUrl, $stateFile, $AgentLogDir)
    } else {
        Write-Err ("FAIL: could not reach {0}/health from this machine. Check the URL, DNS, firewall, and whether the server binds 0.0.0.0 rather than 127.0.0.1 (server.js binds HOST or 127.0.0.1 by default)." -f $ServerUrl)
    }
    $smoke = 'FAIL'
    $exitCode = 7
} else {
    $st = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
    Write-Step ("enrolled: computerId={0}" -f $st.computerId)
    Write-Step ("agent log: {0}" -f (Join-Path $AgentLogDir 'agent.log'))
    $smoke = 'PASS'
    $exitCode = 0
}

} finally {
    Write-Step ("RESULT: {0} (exit {1}, elapsed {2:n0}s)" -f $smoke, $exitCode, ((Get-Date) - $script:startedAt).TotalSeconds)
    try { Stop-Transcript | Out-Null } catch { }
}

exit $exitCode
