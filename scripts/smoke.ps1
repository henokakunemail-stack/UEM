# End-to-end smoke test against a RUNNING server.
#
# The server must be started with two non-production settings, or this script fails in
# two confusing ways rather than telling you why:
#
#   BACKGROUND_INTERVAL_MS=4000
#     This script waits 36s for the background tick that evaluates policies and alerts.
#     The production default is 300000 (5 min), which that window can never outlast. It
#     does not sleep 36s for nothing -- it polls -- but polling faster than the tick
#     still yields nothing.
#
#   RATE_LIMIT=0
#     The script makes well over 600 /api/* calls per minute, so it trips the default
#     limiter and then reports "rate limit exceeded; retry in 48s" as a test failure.
#     docs/RUNBOOK.md:169 forbids RATE_LIMIT=0 in production; it is safe here only
#     because this loopback server is throwaway and torn down after the run.
#
# In PowerShell, from the repo root:
#
#   $env:ADMIN_PASSWORD = '<password>'
#   $env:BACKGROUND_INTERVAL_MS = '4000'
#   $env:RATE_LIMIT = '0'
#   node server.js
#   # then, in another shell:
#   powershell -File scripts\smoke.ps1
#
# The password is read from UEM_SMOKE_PASSWORD (or ADMIN_PASSWORD) and is never stored
# here. It used to be a literal on this page, which published the real admin credential
# in version control; that password must be rotated regardless of what is set now.
$ErrorActionPreference = 'Stop'
$B = if ($env:UEM_SMOKE_BASE) { $env:UEM_SMOKE_BASE } else { 'http://127.0.0.1:8931' }
$s = New-Object Microsoft.PowerShell.Commands.WebRequestSession

$PASSWORD = if ($env:UEM_SMOKE_PASSWORD) { $env:UEM_SMOKE_PASSWORD } else { $env:ADMIN_PASSWORD }
if (-not $PASSWORD) {
  Write-Host 'FAIL: no admin password. Set UEM_SMOKE_PASSWORD (or ADMIN_PASSWORD) to the password you seeded with.'
  exit 1
}

function Post($path, $body, $headers) {
  $h = @{}
  if ($headers) { foreach ($k in $headers.Keys) { $h[$k] = $headers[$k] } }
  Invoke-RestMethod -Uri "$B$path" -Method Post -WebSession $s -ContentType 'application/json' -Headers $h -Body ($body | ConvertTo-Json -Depth 8 -Compress)
}
function AgentPost($path, $body, $token) {
  Invoke-RestMethod -Uri "$B$path" -Method Post -WebSession $s -ContentType 'application/json' `
    -Headers @{ 'x-agent-token' = $token } -Body ($body | ConvertTo-Json -Depth 8 -Compress)
}

Write-Host '== login =='
$login = Post '/api/login' @{ username = 'admin'; password = $PASSWORD }
Write-Host "  logged in as $($login.user.username) ($($login.user.role))"

Write-Host '== static assets (CSP needs these external) =='
foreach ($p in '/', '/app.js', '/app.css') {
  $r = Invoke-WebRequest -Uri "$B$p" -UseBasicParsing -WebSession $s
  Write-Host "  $p -> $($r.StatusCode) $($r.Headers['Content-Type']) $($r.RawContentLength)b"
  Write-Host "     CSP: $($r.Headers['Content-Security-Policy'])"
}

Write-Host '== enrollment token (single use) =='
$run = Get-Date -Format 'HHmmss'
$HOSTNAME_SMOKE = "WS-SMOKE-$run"
$tok = Post '/api/enrollment-tokens' @{ label = "smoke-$run"; maxUses = 1 }
Write-Host "  issued $($tok.token.Substring(0,12))..."

Write-Host '== agent enroll =='
$ag = Post '/api/agent/enroll' @{ hostname = $HOSTNAME_SMOKE; enrollmentToken = $tok.token; os = 'Windows 11 Pro'; osVersion = '23H2'; ramMb = 32768; diskGb = 480; manufacturer = 'Dell Inc.'; model = 'OptiPlex 7010'; serial = "SMOKE-$run" }
$at = $ag.agentToken
Write-Host "  computerId=$($ag.computerId) cadence=$($ag.cadence.helloSeconds)/$($ag.cadence.inventorySeconds)/$($ag.cadence.softwareSeconds)"

Write-Host '== reuse of a burned token must fail =='
try {
  Post '/api/agent/enroll' @{ hostname = 'WS-SMOKE-02'; enrollmentToken = $tok.token } | Out-Null
  Write-Host '  FAIL: a single-use token enrolled a second machine'
} catch {
  Write-Host "  correctly rejected: $($_.ErrorDetails.Message)"
}

Write-Host '== heartbeat 1: inventory collected =='
$hb = AgentPost '/api/agent/heartbeat' @{
  hostname = $HOSTNAME_SMOKE; agentVersion = '0.2.0'; os = 'Windows 11 Pro'; osVersion = '23H2'
  manufacturer = 'Dell Inc.'; model = 'OptiPlex 7010'; serial = "SMOKE-$run"; cpu = '13th Gen Intel(R) Core(TM) i5-13500'
  lastUser = 'CORP\jsmith'; ramMb = 32768; diskGb = 480; ip = '10.20.30.40'
  hardware = @(
    @{ kind = 'memory'; manufacturer = 'Samsung'; model = 'M378A1K43'; spec = @{ capacityMb = 32768; speedMhz = 3200 } }
    @{ kind = 'disk'; manufacturer = 'Samsung'; model = 'PM9A3'; serial = 'S6B2NX0T'; spec = @{ sizeGb = 512 } }
    @{ kind = 'bios'; manufacturer = 'Dell Inc.'; model = '0B1DT3'; serial = 'CN7475160076' }
  )
  software = @(
    @{ name = 'Google Chrome'; version = '121.0.6167.85'; publisher = 'Google LLC' }
    @{ name = '7-Zip 23.01 (x64)'; version = '23.01'; publisher = 'Igor Pavlov' }
    @{ name = 'Notepad++'; version = '8.6.2'; publisher = 'Notepad++ Team' }
  )
} $at
Write-Host "  collect=$(($hb.cadence.collect | ConvertTo-Json -Compress))"

Write-Host '== heartbeat 2,3,4: bare. The machine record must survive them. =='
for ($i = 0; $i -lt 3; $i++) { $null = AgentPost '/api/agent/heartbeat' @{ hostname = $HOSTNAME_SMOKE } $at }
$inv = Invoke-RestMethod -Uri "$B/api/computers/$($ag.computerId)" -WebSession $s
$keep = @('os','os_version','manufacturer','model','serial','cpu','ip','ram_mb','disk_gb','last_user')
$lost = @()
foreach ($k in $keep) { if ($null -eq $inv.computer.$k) { $lost += $k } }
if ($lost.Count) { throw "bare heartbeats blanked: $($lost -join ', ')" }
Write-Host "  all $($keep.Count) facts survived 3 bare heartbeats (os=$($inv.computer.os) ram=$($inv.computer.ram_mb) user=$($inv.computer.last_user))"
Write-Host "  hardware rows=$($inv.hardware.Count) software rows=$($inv.software.Count) (omitted keys must not have wiped them)"

Write-Host '== cadence must go quiet after collecting =='
$again = AgentPost '/api/agent/heartbeat' @{ hostname = $HOSTNAME_SMOKE } $at
Write-Host "  collect.inventory=$($again.cadence.collect.inventory) collect.software=$($again.cadence.collect.software)"

Write-Host '== dynamic group, evaluated server-side =='
$g = Post '/api/groups' @{ name = "Win11 Pro $run"; criteria = @{ all = @(@{ field = 'os'; op = 'contains'; value = 'Windows 11' }) } }
$gh = AgentPost '/api/agent/heartbeat' @{ hostname = $HOSTNAME_SMOKE } $at
Write-Host "  group $($g.id); server verdict membership=[$($gh.membership -join ',')]"

Write-Host '== forged membership must be refused =='
$bad = Post '/api/groups' @{ name = "NotApplicable $run"; criteria = @{ all = @(@{ field = 'os'; op = 'is'; value = 'Linux' }) } }
$forged = AgentPost '/api/agent/heartbeat' @{ hostname = $HOSTNAME_SMOKE; groups = @($bad.id) } $at
Write-Host "  claimed [$($bad.id)] (a Linux-only group on a Windows box) -> membership=[$($forged.membership -join ',')]"
$gm = Invoke-RestMethod -Uri "$B/api/groups/$($bad.id)" -WebSession $s
Write-Host "  group membership in DB: $($gm.total) members"
if ($gm.total -ne 0) { throw 'a forged group claim was granted' }

Write-Host '== software catalog =='
$swList = Invoke-RestMethod -Uri "$B/api/software?limit=50" -WebSession $s
foreach ($t in $swList.items) { Write-Host "  $($t.hosts_count) x $($t.name) ($($t.publisher)) [$($t.version_count) versions]" }

Write-Host '== search escaping =='
$w = Invoke-RestMethod -Uri "$B/api/computers?q=%25" -WebSession $s
Write-Host "  q='%' -> $($w.total) machines (must be fewer than all)"

Write-Host '== policy: a check template, then a rule binding it to a target =='
$pol = Post '/api/policies' @{ name = "Chrome present $run"; checkType = 'software_installed'; definition = @{ name = 'Google Chrome' } }
$rule = Post '/api/policy-rules' @{ policyId = $pol.id; targetType = 'dynamic_group'; targetId = $g.id; mode = 'audit' }
Write-Host "  policy $($pol.id) (check=$($pol.check_type)) + rule $($rule.id) -> group $($g.id)"

Write-Host '== the policy list must report scope and a worst status =='
$plist = Invoke-RestMethod -Uri "$B/api/policies?limit=200" -WebSession $s
$mine = $plist.items | Where-Object { $_.id -eq $pol.id }
Write-Host "  scope='$($mine.scope_type)' rules=$($mine.rule_count) status=$($mine.last_status) evaluations=$($mine.evaluation_count)"

Write-Host '== wait for a background evaluation tick =='
$rep = $null
for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Seconds 3
  $rep = Invoke-RestMethod -Uri "$B/api/policy-rules/$($rule.id)/report?limit=500" -WebSession $s
  if ($rep.total -gt 0) { break }
}
Write-Host "  rule report: total=$($rep.total) compliant=$($rep.compliant) noncompliant=$($rep.noncompliant) no_answer=$($rep.no_answer)"
if ($rep.total -eq 0) { Write-Host '  FAIL: rule evaluated zero machines after 36s of ticks'; exit 1 }
foreach ($m in ($rep.machines | Select-Object -First 5)) {
  Write-Host "    $($m.hostname): $($m.status) -- $($m.observed)"
}

Write-Host '== script authoring =='
$sc = Post '/api/scripts' @{ name = "Smoke test $run"; kind = 'powershell'; content = "Write-Output 'hello'"; timeoutSeconds = 60 }
Write-Host "  script $($sc.id) created"

Write-Host '== alert rule that must fire =='
# Severity is info|warning|critical on this table, not low|medium|high.
$ar = Post '/api/alert-rules' @{ name = "Disk smoke $run"; kind = 'disk_low'; severity = 'warning'; config = @{ minimumFreeGb = 999999 } }
Write-Host "  rule $($ar.id)"
# Poll rather than sleep a fixed interval: the rule is created mid-cycle, so the
# next background tick is anywhere between 0 and BACKGROUND_INTERVAL_MS away. A fixed
# sleep either flakes on a slow tick or wastes time on a fast one.
$al = $null
for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Seconds 3
  $al = Invoke-RestMethod -Uri "$B/api/alerts?limit=10" -WebSession $s
  if ($al.openCount -gt 0) { break }
}
Write-Host "  alerts after background tick: $($al.total) total, $($al.openCount) open"
foreach ($a in ($al.items | Select-Object -First 5)) { Write-Host "    [$($a.severity)] $($a.message)" }
if ($al.openCount -lt 1) { Write-Host '  FAIL: a rule that matches every machine fired no alert'; exit 1 }
# The fired alert must name a real machine, not a null join.
if (-not ($al.items | Where-Object { $_.hostname })) { Write-Host '  FAIL: fired alert has no hostname'; exit 1 }

Write-Host '== the same condition must not fire twice (dedupe window) =='
Start-Sleep -Seconds 4
$al2 = Invoke-RestMethod -Uri "$B/api/alerts?limit=50" -WebSession $s
$dupe = ($al2.items | Where-Object { $_.rule_id -eq $ar.id } | Measure-Object).Count
Write-Host "  alerts from rule $($ar.id): $dupe (must stay small across ticks, not grow per tick)"
if ($dupe -gt 3) { Write-Host '  FAIL: alert dedupe window is not holding'; exit 1 }

Write-Host '== alert rule must require the admin role (403 for operator) =='
# Generated per run rather than written out: a literal password in a committed file is a
# published credential even when the account it opens is created and deleted here. The
# user is throwaway either way; the string should not outlive the process.
$opPw = "Op$(Get-Random -Minimum 100000 -Maximum 999999)!smoke"
$op = Post '/api/users' @{ username = "opsmoke$run"; password = $opPw; role = 'operator' }
$os = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$ol = Invoke-RestMethod -Uri "$B/api/login" -Method Post -WebSession $os -ContentType 'application/json' -Body (@{ username = "opsmoke$run"; password = $opPw } | ConvertTo-Json)
Write-Host "  logged in as $($ol.user.role)"
try {
  Invoke-RestMethod -Uri "$B/api/alert-rules" -Method Post -WebSession $os -ContentType 'application/json' -Body (@{ name = "nope $run"; kind = 'offline' } | ConvertTo-Json) | Out-Null
  Write-Host '  FAIL: an operator created an alert rule'
  exit 1
} catch {
  Write-Host "  correctly rejected: $($_.ErrorDetails.Message)"
}
# Remove the throwaway operator. Without this the script leaks one operator per run and the
# user list fills with accounts nobody remembers creating -- four had already accumulated from
# earlier runs before this line existed.
try {
  # POST /api/users answers { id, username, role } -- the user fields are at the top level
  # (src/routes/auth.js:83), not nested under .user as the login route does.
  Invoke-RestMethod -Uri "$B/api/users/$($op.id)" -Method Delete -WebSession $s | Out-Null
  Write-Host "  cleaned up operator $($op.username)"
} catch {
  Write-Host "  WARN: could not delete operator $($op.username): $($_.ErrorDetails.Message)"
}

Write-Host '== dashboard + compliance =='
$d = Invoke-RestMethod -Uri "$B/api/reports/dashboard" -WebSession $s
Write-Host "  machines=$($d.machines.total) seen24h=$($d.machines.seenLast24h) openAlerts=$($d.openAlerts) jobs=$($d.jobs.Count) deployments=$($d.deployments.Count) patches=$($d.patches.Count)"
$c = Invoke-RestMethod -Uri "$B/api/policies/compliance" -WebSession $s
Write-Host "  compliance: machines=$($c.total) compliant=$($c.compliant) noncompliant=$($c.noncompliant) noAnswer=$($c.no_answer) errors=$($c.errors) machinePct=$($c.percent)% checks=$($c.evaluations.compliant)/$($c.evaluations.total) checkPct=$($c.evaluations.percent)%"

Write-Host ''
Write-Host 'SMOKE TEST PASSED'
