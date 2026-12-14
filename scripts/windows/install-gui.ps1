<#
.SYNOPSIS
  A window that installs, changes and removes the dcs-webgui-agent Windows
  Service. Start it with Install.cmd.

.DESCRIPTION
  A front end for install.ps1 and uninstall.ps1 in the same folder. The window
  reads the values of the installed service, shows them as fields and
  checkboxes, builds the parameters for install.ps1 from what changed and runs
  it, showing the output. It asks for administrator rights itself.
  See docs/Why.md#why-is-the-installer-window-a-front-end-that-runs-installps1

  Needs the release zip's files next to it: agent.exe, nssm.exe, install.ps1,
  uninstall.ps1 and the 7zip folder.
#>

# ---- parameters the window builds for install.ps1 ----

# quotes a text as a powershell string literal, every kind of single quote is doubled
function ConvertTo-PsLiteral {
    param([string]$Text)
    # powershell also ends a literal at the curly single quotes
    return "'" + [regex]::Replace($Text, "['\u2018\u2019\u201A\u201B]", '$0$0') + "'"
}

# the command line text that runs install.ps1 with the given parameters and ends with its exit code
function New-InstallCommand {
    param([string]$ScriptPath, [System.Collections.IDictionary]$Parameters)
    $call = "& " + (ConvertTo-PsLiteral $ScriptPath)
    foreach ($name in $Parameters.Keys) {
        $value = $Parameters[$name]
        # branch: a switch is written as -Name:$true or -Name:$false
        if ($value -is [bool]) {
            $call += " -${name}:" + $(if ($value) { '$true' } else { '$false' })
        # branch: a number needs no quotes
        } elseif ($value -is [int]) {
            $call += " -$name $value"
        # branch: any other value is a quoted literal, an empty one clears the stored value
        } else {
            $call += " -$name " + (ConvertTo-PsLiteral ([string]$value))
        }
    }
    return "`$ErrorActionPreference = 'Stop'; try { $call; exit 0 } catch { Write-Host (`"Failed: `" + `$_.Exception.Message); exit 1 }"
}

# the form powershell.exe -EncodedCommand takes, so no command line quoting is involved
function ConvertTo-EncodedCommand {
    param([string]$Text)
    return [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($Text))
}

# the parameters of install.ps1 that the form changes compared to the baseline
function Get-ChangedParameters {
    param($Form, $Baseline)
    $changed = [ordered]@{}

    if ($Form.SavedGamesRoot.Trim() -ne $Baseline.SavedGamesRoot) {
        $changed["DcsSavedGamesRoot"] = $Form.SavedGamesRoot.Trim()
    }
    if ([int]$Form.Port -ne [int]$Baseline.Port) {
        $changed["AgentPort"] = [int]$Form.Port
    }
    # the box says allow, the parameter says disable
    if ((-not $Form.AllowModDownloads) -ne [bool]$Baseline.ModDownloadsOff) {
        $changed["DisableModDownloads"] = (-not $Form.AllowModDownloads)
    }
    $bind = if ($Form.BindEnabled) { $Form.BindAddress.Trim() } else { "" }
    if ($bind -ne $Baseline.BindAddress) {
        $changed["AgentBindAddress"] = $bind
    }
    $gate = if ($Form.GateEnabled) { $Form.GateAddress.Trim() } else { "" }
    if ($gate -ne $Baseline.GateAddress) {
        # branch: install.ps1 never widens a rule on an empty value, Any does it on purpose
        $changed["AuthGateAddress"] = $(if ($gate) { $gate } else { "Any" })
    }
    $token = if ($Form.TokenEnabled) { $Form.Token } else { "" }
    if ($token -ne $Baseline.Token) {
        $changed["MissionAgentToken"] = $token
    }
    return $changed
}

# ---- checks of the form ----

# lists what stops the form from being applied, empty when it can be
function Test-FormState {
    param($Form, [bool]$FolderExists, [string[]]$LocalAddresses)
    $errors = @()

    if (-not $Form.SavedGamesRoot.Trim()) {
        $errors += "Choose the Saved Games folder."
    } elseif (-not $FolderExists) {
        $errors += "The Saved Games folder does not exist."
    }

    $port = 0
    if (-not [int]::TryParse("$($Form.Port)".Trim(), [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        $errors += "The port must be a number from 1 to 65535."
    }

    if ($Form.BindEnabled) {
        if (-not $Form.BindAddress.Trim()) {
            $errors += "Enter the address the agent listens on."
        } else {
            # branch: install.ps1 throws for a text that is no ip, that text is the error
            try { $null = Get-BindAddressProblems -Address $Form.BindAddress.Trim() -LocalAddresses $LocalAddresses }
            catch { $errors += $_.Exception.Message }
        }
    }
    if ($Form.GateEnabled -and -not $Form.GateAddress.Trim()) {
        $errors += "Enter the address of the auth gate."
    }
    if ($Form.TokenEnabled -and -not $Form.Token) {
        $errors += "Enter the token or untick the box to let the agent make one."
    }
    return $errors
}

# lists what is risky about the form but does not stop it
function Get-FormWarnings {
    param($Form, [bool]$HasInstanceFolders, [bool]$FirewallWasOpen, [string[]]$LocalAddresses)
    $warnings = @()

    if (-not $HasInstanceFolders) {
        $warnings += "No DCS instance folder under this Saved Games folder. If DCS runs under another account, choose that account's folder."
    }
    if ($Form.BindEnabled -and $Form.BindAddress.Trim()) {
        # branch: a bad address was reported as an error already, nothing to add
        try {
            $warnings += @(Get-BindAddressProblems -Address $Form.BindAddress.Trim() -LocalAddresses $LocalAddresses)
        } catch { }
    }
    # open when no restriction is ticked and no rule was narrowed earlier
    if (-not $Form.GateEnabled -and $FirewallWasOpen -and -not $Form.BindEnabled) {
        $warnings += "The agent is reachable from any source on any interface. Bind it to one address or accept only the auth gate's address."
    }
    return $warnings
}

# lists the files of the release zip that are missing next to the script
function Get-PackageProblems {
    param([string]$Directory)
    $needed = @("agent.exe", "nssm.exe", "install.ps1", "uninstall.ps1", "7zip\7z.exe", "7zip\7z.dll")
    return @($needed | Where-Object { -not (Test-Path (Join-Path $Directory $_)) })
}

# ---- what is installed ----

# the slot letter a junction target names, empty for anything else
function Get-SlotFromTarget {
    param([string]$Target)
    if ($Target -match "[\\/]releases[\\/]([ab])[\\/]?$") { return $Matches[1] }
    return ""
}

# the version text of the package, unknown when the file is missing
function Get-PackageVersion {
    param([string]$Directory)
    $path = Join-Path $Directory "VERSION"
    if (-not (Test-Path $path)) { return "unknown" }
    return (Get-Content -Path $path -Raw).Trim()
}

# the token the agent wrote, empty when the file is not there yet
function Read-AgentToken {
    param([string]$InstallDir)
    $path = Join-Path $InstallDir "agent-token.txt"
    if (-not (Test-Path $path)) { return "" }
    return (Get-Content -Path $path -Raw).Trim()
}
