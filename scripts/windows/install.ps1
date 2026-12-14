<#
.SYNOPSIS
  Installs dcs-webgui-agent as a Windows Service, on the same machine that
  runs the DCS server(s) it's paired with.

.DESCRIPTION
  Copies agent.exe into releases\a\ under a fixed install directory, and
  points a "current" directory junction at it. Checksum-verifies a pinned
  NSSM build to wrap current\agent.exe as a proper Windows Service, using
  the nssm.exe the release zip vendors next to this script when it
  matches, falling back to downloading one from nssm.cc only when that
  vendored copy is missing or stale. Sets the required config as
  service-scoped environment variables, creates a Windows Firewall rule
  for each A/B slot, and starts it. No UI. Status/output goes to a plain
  rotating log file.

  A re-run keeps the values of the installed service: a parameter that
  is left out takes the stored value, a parameter that is passed wins.
  Pass -AgentBindAddress "" or -MissionAgentToken "" to clear one.
  Variables the installer does not know are kept as they are.
  See docs/Why.md#why-does-installps1-reuse-the-values-of-the-installed-service

  See docs/Why.md#why-does-installps1-only-ever-point-the-junction-at-slot-a
  for why the junction always resets to releases\a\ on every run.

.PARAMETER MissionAgentToken
  Shared bearer token the auth-gate uses to authenticate to this agent.
  Optional, omit it and the agent generates its own on first start, saved
  to agent-token.txt in the install directory. Read that file to get the
  value, then set MISSION_AGENT_TOKEN to match on the auth-gate side. Pass
  this parameter only to pin a specific value instead (e.g. restoring a
  known-good token). A re-run keeps the pinned token of the installed
  service, pass "" to drop it.

.PARAMETER DcsSavedGamesRoot
  Path to the Windows user's "Saved Games" folder that holds every DCS
  instance directory, e.g. C:\Users\dcsservice\Saved Games. Optional,
  defaults to the installing user's own "Saved Games" folder. Pass this
  explicitly when the service should look under a different account's
  folder instead, e.g. a dedicated dcsservice account DCS actually runs
  under. A re-run keeps the folder of the installed service.

.PARAMETER AgentPort
  Port the agent listens on. Must match MISSION_AGENT_URL's port on the
  auth-gate side. A re-run keeps the port of the installed service.

.PARAMETER AgentBindAddress
  Local interface the agent listens on. Optional, defaults to "" (bind
  every interface). Pass the address of the interface reachable from the
  auth-gate VM to narrow it, e.g. a hypervisor-internal virtual switch
  address. Must be an IP address. A re-run keeps the address of the
  installed service, pass "" to bind every interface again.

.PARAMETER DisableModDownloads
  Turns off the download of mods from the library through the auth
  gate. Optional, downloads are on by default. A re-run keeps the stored
  setting, pass -DisableModDownloads:$false to turn downloads on again.
  See docs/Why.md#why-can-the-agent-turn-mod-downloads-off

.PARAMETER AuthGateAddress
  Remote address the Windows Firewall rules restrict inbound connections
  to. Optional, defaults to "" (any source may connect). Pass the
  auth-gate VM's address to narrow it.

.PARAMETER AgentExePath
  Path to the built agent.exe (see scripts/build-agent-exe.sh, run elsewhere
  and copied to this host). Defaults to agent.exe sitting next to this script.

.PARAMETER NssmSourcePath
  Path to a vendored nssm.exe to install from, skipping the download from
  nssm.cc entirely when it's present and matches NssmExeSha256. Defaults
  to nssm.exe sitting next to this script, the release zip ships one
  there (see scripts/windows/nssm.exe in the repo).

.PARAMETER SevenZipSourceDir
  Folder holding the vendored 7-Zip files (7z.exe, 7z.dll, License.txt) the
  agent needs to unpack mod archives. Defaults to the 7zip folder next to
  this script, the release zip ships one there (see scripts/windows/7zip in
  the repo). Both programs must match the pinned SHA-256 values.

.EXAMPLE
  .\install.ps1

.EXAMPLE
  .\install.ps1 -DcsSavedGamesRoot "C:\Users\dcsservice\Saved Games"

.EXAMPLE
  .\install.ps1 -MissionAgentToken "long-random-token" -DcsSavedGamesRoot "C:\Users\dcsservice\Saved Games"
#>

#Requires -RunAsAdministrator

param(
    [string]$MissionAgentToken = "",
    [string]$DcsSavedGamesRoot = "$env:USERPROFILE\Saved Games",
    [int]$AgentPort = 4000,
    [string]$AgentBindAddress = "",
    [string]$AuthGateAddress = "",
    [string]$AgentExePath = "$PSScriptRoot\agent.exe",
    [string]$NssmSourcePath = "$PSScriptRoot\nssm.exe",
    [string]$SevenZipSourceDir = "$PSScriptRoot\7zip",
    [switch]$DisableModDownloads,
    [string]$InstallDir = "C:\Program Files\dcs-webgui-agent",
    [string]$ServiceName = "DcsWebguiAgent"
)

$ErrorActionPreference = "Stop"

# ---- helpers for reusing the installed service's values ----

# turns "key=value" lines into an ordered table, an empty value counts as unset
function ConvertFrom-EnvLines {
    param([string[]]$Lines)
    $values = [ordered]@{}
    foreach ($line in @($Lines)) {
        $text = ("$line" -replace "[\r\n]+$", "")
        # the first = splits, so a value may hold more of them
        $at = $text.IndexOf("=")
        # branch: blank line or no key, nothing to keep
        if ($at -lt 1) { continue }
        $key = $text.Substring(0, $at).Trim()
        $value = $text.Substring($at + 1)
        # branch: empty value, drop an earlier value of the same key
        if ($value -eq "") { $values.Remove($key); continue }
        # branch: a later line wins over an earlier one
        $values[$key] = $value
    }
    return $values
}

# reads the environment of the installed service from the registry, empty when there is none
function Read-InstalledEnv {
    param([string]$Name)
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name\Parameters"
    try {
        $lines = (Get-ItemProperty -Path $key -Name AppEnvironmentExtra -ErrorAction Stop).AppEnvironmentExtra
    } catch {
        # branch: no service, or one without environment values
        return [ordered]@{}
    }
    return ConvertFrom-EnvLines -Lines $lines
}

# lists what is wrong with a bind address, empty when it looks fine, throws when it is no ip
function Get-BindAddressProblems {
    param([string]$Address, [string[]]$LocalAddresses)
    # branch: empty binds every interface
    if (-not $Address) { return @("an empty address binds every interface") }

    # the agent hands the text to listen, so only an ip is accepted, a scope id is cut off
    $bare = $Address -replace "%.*$", ""
    $ip = $null
    $isIp = if ($bare.Contains(":")) {
        [System.Net.IPAddress]::TryParse($bare, [ref]$ip)
    } else {
        ($bare -match "^\d{1,3}(\.\d{1,3}){3}$") -and [System.Net.IPAddress]::TryParse($bare, [ref]$ip)
    }
    if (-not $isIp) {
        throw "AgentBindAddress '$Address' is not an IP address. Pass one, or `"`" to bind every interface."
    }

    # branch: wildcard, same as empty
    if ($ip.Equals([System.Net.IPAddress]::Any) -or $ip.Equals([System.Net.IPAddress]::IPv6Any)) {
        return @("$Address binds every interface")
    }
    # branch: loopback, only this host can connect
    if ([System.Net.IPAddress]::IsLoopback($ip)) {
        return @("$Address is a loopback address, only this host can reach the agent, the auth gate cannot")
    }

    $problems = @()
    # branch: address that no interface of this host has
    $local = @($LocalAddresses | ForEach-Object { ($_ -replace "%.*$", "").ToLowerInvariant() })
    if ($local -notcontains $ip.ToString().ToLowerInvariant()) {
        $problems += "$Address is not an address of this host, the service will not start until it exists"
    }
    # branch: address outside the private ranges
    $b = $ip.GetAddressBytes()
    if ($ip.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
        $private = ($b[0] -eq 10) -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or
            ($b[0] -eq 192 -and $b[1] -eq 168) -or ($b[0] -eq 169 -and $b[1] -eq 254)
    } else {
        $private = $ip.IsIPv6LinkLocal -or (($b[0] -band 0xFE) -eq 0xFC)
    }
    if (-not $private) {
        $problems += "$Address is outside the private address ranges, the agent may face the internet"
    }
    return $problems
}

# ---- reuse what the installed service holds ----

$InstalledEnv = Read-InstalledEnv -Name $ServiceName
# the names this script writes itself, everything else in the table is carried over
$PinnedEnvNames = @("MISSION_AGENT_TOKEN_FILE", "AGENT_LOG_FILE", "AGENT_KEY_STATE_FILE", "SEVEN_ZIP_PATH")
$KnownEnvNames = @("DCS_SAVED_GAMES_ROOT", "AGENT_PORT", "AGENT_BIND_ADDRESS", "AGENT_MOD_DOWNLOADS", "MISSION_AGENT_TOKEN")
$ReusedNotes = @()
$ReusedOtherNames = @()

# a parameter left out takes the stored value, a parameter that was passed wins
if (-not $PSBoundParameters.ContainsKey("DcsSavedGamesRoot") -and $InstalledEnv["DCS_SAVED_GAMES_ROOT"]) {
    $DcsSavedGamesRoot = $InstalledEnv["DCS_SAVED_GAMES_ROOT"]
    $ReusedNotes += "DCS_SAVED_GAMES_ROOT=$DcsSavedGamesRoot"
}
$storedPort = 0
if (-not $PSBoundParameters.ContainsKey("AgentPort") -and [int]::TryParse("$($InstalledEnv["AGENT_PORT"])", [ref]$storedPort) -and $storedPort -gt 0) {
    $AgentPort = $storedPort
    $ReusedNotes += "AGENT_PORT=$AgentPort"
}
if (-not $PSBoundParameters.ContainsKey("AgentBindAddress") -and $InstalledEnv["AGENT_BIND_ADDRESS"]) {
    $AgentBindAddress = $InstalledEnv["AGENT_BIND_ADDRESS"]
    $ReusedNotes += "AGENT_BIND_ADDRESS=$AgentBindAddress"
}
if (-not $PSBoundParameters.ContainsKey("DisableModDownloads") -and $InstalledEnv["AGENT_MOD_DOWNLOADS"] -eq "off") {
    $DisableModDownloads = [switch]::new($true)
    $ReusedNotes += "AGENT_MOD_DOWNLOADS=off"
}
# the token is a secret, only its name is shown
if (-not $PSBoundParameters.ContainsKey("MissionAgentToken") -and $InstalledEnv["MISSION_AGENT_TOKEN"]) {
    $MissionAgentToken = $InstalledEnv["MISSION_AGENT_TOKEN"]
    $ReusedNotes += "MISSION_AGENT_TOKEN (kept, not shown)"
}
# variables this script does not know are carried over unchanged, only their names are shown
$ExtraEnvLines = @()
foreach ($name in $InstalledEnv.Keys) {
    if ($KnownEnvNames -contains $name -or $PinnedEnvNames -contains $name) { continue }
    $ExtraEnvLines += "$name=$($InstalledEnv[$name])"
    $ReusedOtherNames += $name
}
if ($ReusedOtherNames) { $ReusedNotes += "other variables: $($ReusedOtherNames -join ', ')" }
if ($ReusedNotes) {
    Write-Host "==> Reusing from the installed service: $($ReusedNotes -join '; ')"
}

# one rule per a/b slot, a rule pointed at the current junction never
# matches, see docs/FAQ.md#why-does-a-windows-firewall-rule-need-two-copies-one-per-slot
$FirewallRules = @(
    @{ Name = "DcsWebguiAgent-SlotA"; Program = "$InstallDir\releases\a\agent.exe" }
    @{ Name = "DcsWebguiAgent-SlotB"; Program = "$InstallDir\releases\b\agent.exe" }
)

# the remote address of an existing rule, "" when the rule is missing
function Get-RuleRemoteAddress {
    param([string]$RuleName)
    $rule = Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue
    if (-not $rule) { return "" }
    return (@(($rule | Get-NetFirewallAddressFilter).RemoteAddress) -join ",")
}

# ---- checks before anything is changed ----

if (-not (Test-Path $AgentExePath)) {
    throw "agent.exe not found at '$AgentExePath'. Build it first (scripts/build-agent-exe.sh) and copy it next to this script, or pass -AgentExePath."
}
if (-not (Test-Path $DcsSavedGamesRoot)) {
    throw "DcsSavedGamesRoot '$DcsSavedGamesRoot' does not exist."
}
# a non-blocking hint, not an error, the default is only a guess at
# which account DCS actually runs under
# see docs/Why.md#why-does-dcssavedgamesroot-default-to-the-installing-user
if (-not (Get-ChildItem -Path $DcsSavedGamesRoot -Directory -ErrorAction SilentlyContinue)) {
    Write-Host "==> Warning: DcsSavedGamesRoot '$DcsSavedGamesRoot' has no DCS instance folders yet. If DCS runs under a different account, pass -DcsSavedGamesRoot explicitly."
}
# same non-blocking-hint style, see
# docs/Why.md#why-are-bind-address-and-firewall-remote-address-two-separate-install-params
$localAddresses = @(Get-NetIPAddress -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress })
foreach ($problem in (Get-BindAddressProblems -Address $AgentBindAddress -LocalAddresses $localAddresses)) {
    Write-Host "==> Warning: AgentBindAddress: $problem. See docs/Why.md#why-are-bind-address-and-firewall-remote-address-two-separate-install-params"
}
# the firewall is open unless this run narrows it or every rule is narrowed already
$firewallOpen = $false
if (-not $AuthGateAddress) {
    foreach ($rule in $FirewallRules) {
        $remote = Get-RuleRemoteAddress -RuleName $rule.Name
        if (-not $remote -or $remote -eq "Any") { $firewallOpen = $true }
    }
}
if (-not $AuthGateAddress -and $firewallOpen) {
    Write-Host "==> Warning: -AuthGateAddress not set and the firewall rules are open. The agent is reachable from any source until it is passed."
}

Write-Host "==> Creating install directory $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

# Program Files otherwise inherits Users:read-execute, letting any
# local account read agent-token.txt; NSSM runs this service as
# LocalSystem, so SYSTEM plus Administrators (locale-proof SIDs) is enough
icacls $InstallDir /inheritance:r | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls /inheritance:r failed on $InstallDir (exit $LASTEXITCODE)." }
icacls $InstallDir /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls /grant:r failed on $InstallDir (exit $LASTEXITCODE)." }

# stop (not remove yet, nssm isn't resolved until below) any existing
# service before touching releases\a, which a running install already
# has locked, see docs/Why.md#why-does-installps1-stop-the-service-twice
if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
    Write-Host "==> Existing service found, stopping before reinstall"
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
}

Write-Host "==> Copying agent.exe into releases\a"
$SlotADir = "$InstallDir\releases\a"
New-Item -ItemType Directory -Force -Path $SlotADir | Out-Null
Copy-Item -Path $AgentExePath -Destination "$SlotADir\agent.exe" -Force

Write-Host "==> Pointing current\ at releases\a"
$CurrentLink = "$InstallDir\current"
# removes the junction alone, without a delete prompt
# see docs/Why.md#why-does-installps1-not-use-remove-item-on-the-current-junction
if (Test-Path $CurrentLink) { [System.IO.Directory]::Delete($CurrentLink) }
New-Item -ItemType Junction -Path $CurrentLink -Target $SlotADir | Out-Null

# nssm pinned to the 2.24 stable release, both checksums verified once
# see docs/Why.md#why-are-both-nssm-checksums-pinned-instead-of-fetched-fresh
$NssmExeSha256 = "F689EE9AF94B00E9E3F0BB072B34CAAF207F32DCB4F5782FC9CA351DF9A06C97"
$NssmUrl = "https://nssm.cc/release/nssm-2.24.zip"
$NssmSha256 = "727D1E42275C605E0F04ABA98095C38A8E1E46DEF453CDFFCE42869428AA6743"
$NssmZip = "$env:TEMP\nssm-2.24.zip"
$NssmExtractDir = "$env:TEMP\nssm-2.24-extract"
$NssmExePath = "$InstallDir\nssm.exe"

if (-not (Test-Path $NssmExePath)) {
    $vendoredIsFresh = (Test-Path $NssmSourcePath) -and
        ((Get-FileHash -Path $NssmSourcePath -Algorithm SHA256).Hash -eq $NssmExeSha256)

    if ($vendoredIsFresh) {
        Write-Host "==> Using vendored nssm.exe, no download needed"
        Copy-Item -Path $NssmSourcePath -Destination $NssmExePath -Force
    } else {
        if (Test-Path $NssmSourcePath) {
            Write-Host "==> Vendored nssm.exe at $NssmSourcePath doesn't match the pinned checksum, falling back to nssm.cc"
        }
        Write-Host "==> Downloading NSSM"
        Invoke-WebRequest -Uri $NssmUrl -OutFile $NssmZip

        $actualHash = (Get-FileHash -Path $NssmZip -Algorithm SHA256).Hash
        if ($actualHash -ne $NssmSha256) {
            Remove-Item -Path $NssmZip -Force -ErrorAction SilentlyContinue
            throw "NSSM download checksum mismatch: expected $NssmSha256, got $actualHash. Refusing to install a tampered or corrupted binary."
        }

        Write-Host "==> Extracting NSSM"
        Expand-Archive -Path $NssmZip -DestinationPath $NssmExtractDir -Force
        Copy-Item -Path "$NssmExtractDir\nssm-2.24\win64\nssm.exe" -Destination $NssmExePath -Force
        Remove-Item -Path $NssmZip, $NssmExtractDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 7-Zip 26.06 from the official release, both files verified once
# see docs/Why.md#why-is-7-zip-shipped-with-the-agent-and-kept-in-installdir
$SevenZipExeSha256 = "DC0493429FE28136FCB177A0E77C9875CBB3B0BFF5F2F8EEBA4DF302E98CEF76"
$SevenZipDllSha256 = "500DB9EB17F3C21B729BA41DD02ECFE1823DA05028C7E4BA129084CC74CC364E"
$SevenZipDir = "$InstallDir\7zip"
$SevenZipExePath = "$SevenZipDir\7z.exe"

# copies the vendored 7-Zip next to the agent, never into a release slot that self-update replaces
$sevenZipFiles = @("7z.exe", "7z.dll", "License.txt")
$sevenZipSourceOk = (Test-Path "$SevenZipSourceDir\7z.exe") -and (Test-Path "$SevenZipSourceDir\7z.dll")
if ($sevenZipSourceOk) {
    # branch: a file that does not match its pinned hash is refused, not skipped
    if ((Get-FileHash -Path "$SevenZipSourceDir\7z.exe" -Algorithm SHA256).Hash -ne $SevenZipExeSha256) {
        throw "7z.exe in $SevenZipSourceDir does not match the pinned checksum. Refusing to install a changed binary."
    }
    if ((Get-FileHash -Path "$SevenZipSourceDir\7z.dll" -Algorithm SHA256).Hash -ne $SevenZipDllSha256) {
        throw "7z.dll in $SevenZipSourceDir does not match the pinned checksum. Refusing to install a changed binary."
    }
    Write-Host "==> Copying 7-Zip into $SevenZipDir"
    New-Item -ItemType Directory -Force -Path $SevenZipDir | Out-Null
    foreach ($name in $sevenZipFiles) {
        if (Test-Path "$SevenZipSourceDir\$name") { Copy-Item -Path "$SevenZipSourceDir\$name" -Destination "$SevenZipDir\$name" -Force }
    }
} elseif (-not (Test-Path $SevenZipExePath)) {
    # branch: no 7-Zip here and none installed earlier, mods cannot be unpacked
    Write-Host "==> Warning: no 7-Zip found in $SevenZipSourceDir. Mod archives cannot be installed until the release zip's 7zip folder sits next to this script and the script runs again."
}

# idempotent reinstall, tear down any prior registration first
$existingService = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existingService) {
    Write-Host "==> Existing service found, stopping and removing before reinstall"
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    & $NssmExePath remove $ServiceName confirm | Out-Null
}

Write-Host "==> Registering service $ServiceName"
& $NssmExePath install $ServiceName "$CurrentLink\agent.exe"
& $NssmExePath set $ServiceName AppDirectory $InstallDir

# nssm's AppEnvironmentExtra takes one key=value pair per line, as a
# single parameter value, not separate command-line arguments

# the token/log/key-state file vars are pinned to the stable InstallDir,
# not agent.js's own slot-relative default
# see docs/Why.md#why-are-token-and-log-paths-pinned-to-installdir
$envLines = @(
    "DCS_SAVED_GAMES_ROOT=$DcsSavedGamesRoot",
    "AGENT_PORT=$AgentPort",
    "MISSION_AGENT_TOKEN_FILE=$InstallDir\agent-token.txt",
    "AGENT_LOG_FILE=$InstallDir\agent.log",
    "AGENT_KEY_STATE_FILE=$InstallDir\agent-key-state.json"
)
# variables of the installed service that this script does not know
$envLines += $ExtraEnvLines
if ($MissionAgentToken) {
    $envLines += "MISSION_AGENT_TOKEN=$MissionAgentToken"
}
if ($AgentBindAddress) {
    $envLines += "AGENT_BIND_ADDRESS=$AgentBindAddress"
}
# the agent refuses mod downloads when this is "off", left out it allows them
if ($DisableModDownloads) {
    $envLines += "AGENT_MOD_DOWNLOADS=off"
}
# the agent finds 7-Zip through this path, set only when the program is there
if (Test-Path $SevenZipExePath) {
    $envLines += "SEVEN_ZIP_PATH=$SevenZipExePath"
}
& $NssmExePath set $ServiceName AppEnvironmentExtra ($envLines -join "`n")

& $NssmExePath set $ServiceName AppStdout "$InstallDir\agent.log"
& $NssmExePath set $ServiceName AppStderr "$InstallDir\agent.log"
& $NssmExePath set $ServiceName AppRotateFiles 1
& $NssmExePath set $ServiceName AppRotateOnline 1
& $NssmExePath set $ServiceName AppRotateBytes 10485760
& $NssmExePath set $ServiceName Start SERVICE_AUTO_START
& $NssmExePath set $ServiceName AppExit Default Restart
& $NssmExePath set $ServiceName AppRestartDelay 5000

Write-Host "==> Configuring Windows Firewall"
foreach ($rule in $FirewallRules) {
    if (-not (Get-NetFirewallRule -Name $rule.Name -ErrorAction SilentlyContinue)) {
        if ($AuthGateAddress) {
            New-NetFirewallRule -Name $rule.Name -DisplayName $rule.Name -Direction Inbound -Action Allow -Program $rule.Program -RemoteAddress $AuthGateAddress | Out-Null
        } else {
            New-NetFirewallRule -Name $rule.Name -DisplayName $rule.Name -Direction Inbound -Action Allow -Program $rule.Program | Out-Null
        }
        Write-Host "    Created: $($rule.Name)"
    } elseif ($AuthGateAddress) {
        # a bare re-run never touches an already-existing rule's scope,
        # so a previously-restricted rule is never widened back to Any
        # see docs/Why.md#why-does-installps1-only-update-a-firewall-rules-scope-when-authgateaddress-is-passed
        Set-NetFirewallRule -Name $rule.Name -Program $rule.Program -RemoteAddress $AuthGateAddress
        Write-Host "    Updated: $($rule.Name)"
    } else {
        Write-Host "    Left as-is: $($rule.Name), remote address $(Get-RuleRemoteAddress -RuleName $rule.Name)"
    }
}

Write-Host "==> Starting service"
Start-Service -Name $ServiceName

Write-Host "==> Done. Service '$ServiceName' is running."
Write-Host "    Status:  Get-Service $ServiceName"
Write-Host "    Log:     $InstallDir\agent.log"
Write-Host "    Remove:  uninstall.ps1"
if (-not $MissionAgentToken) {
    # single quotes keep a path with a space (program files) in one piece when pasted
    Write-Host "    Token:   Get-Content '$InstallDir\agent-token.txt'"
    Write-Host "             Set this as MISSION_AGENT_TOKEN on the auth-gate side."
}
