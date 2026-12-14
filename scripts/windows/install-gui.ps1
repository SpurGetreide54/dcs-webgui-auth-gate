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
    # no progress bars, with a redirected error stream they arrive as xml in the log
    return "`$ErrorActionPreference = 'Stop'; `$ProgressPreference = 'SilentlyContinue'; try { $call; exit 0 } catch { Write-Host (`"Failed: `" + `$_.Exception.Message); exit 1 }"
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

# ---- the log text ----

# removes the nul characters nssm leaves in its utf-16 output, null when nothing is left of the line
function Get-CleanLogLine {
    param([string]$Line)
    $clean = $Line.Replace([string][char]0, "")
    # branch: a line of nul characters only, the other half of a utf-16 line break
    if ($Line.Length -gt 0 -and $clean.Length -eq 0) { return $null }
    return $clean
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

# the token the agent really uses, a pinned one wins over the generated one in the file like in the agent
function Get-EffectiveToken {
    param([string]$Pinned, [string]$FromFile)
    if ($Pinned) { return $Pinned }
    return $FromFile
}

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

# ---- start: administrator rights, one window at a time ----

# the window itself, the functions above run without it in the logic check
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# shows a message box, used for every error before and outside the main window
function Show-Message {
    param([string]$Text, [string]$Icon = "Error")
    [void][System.Windows.Forms.MessageBox]::Show($Text, "DCS Web GUI agent installer", "OK", $Icon)
}

$ScriptDir = $PSScriptRoot
$InstallDir = "C:\Program Files\dcs-webgui-agent"
$ServiceName = "DcsWebguiAgent"
$PowerShellExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $isAdmin = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

    # branch: not elevated, start this script again through the UAC prompt and leave
    # see docs/Why.md#why-does-only-the-installer-window-ask-for-administrator-rights
    if (-not $isAdmin) {
        try {
            Start-Process -FilePath $PowerShellExe -Verb RunAs -ArgumentList @(
                "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", "`"$PSCommandPath`""
            )
        } catch {
            Show-Message "The installer needs administrator rights to install a service. It was not started."
            exit 1
        }
        exit 0
    }

    # a second window would run a second install into the same folder
    $createdNew = $false
    $mutex = New-Object System.Threading.Mutex($true, "Global\DcsWebguiAgentInstaller", [ref]$createdNew)
    if (-not $createdNew) {
        Show-Message "The installer is already open." "Information"
        exit 0
    }

    # ---- helpers of install.ps1, loaded without running it ----

    # only the function definitions are kept, the rest of the script would install things
    $parseTokens = $null; $parseErrors = $null
    $installAst = [System.Management.Automation.Language.Parser]::ParseFile("$ScriptDir\install.ps1", [ref]$parseTokens, [ref]$parseErrors)
    if ($parseErrors) { throw "install.ps1 next to this script cannot be read: $($parseErrors[0].Message)" }
    foreach ($definition in $installAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
        . ([scriptblock]::Create($definition.Extent.Text))
    }

    # ---- what is installed ----

    # reads the service, its stored values, the active slot and the firewall rules
    function Get-InstalledState {
        $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        $stored = Read-InstalledEnv -Name $ServiceName

        # the junction target names the slot, a missing junction means none
        $slot = ""
        $link = Get-Item -Path "$InstallDir\current" -ErrorAction SilentlyContinue
        if ($link -and $link.Target) { $slot = Get-SlotFromTarget ([string]@($link.Target)[0]) }

        # the firewall is open when a rule is missing or has no remote address
        $open = $false
        $scope = ""
        foreach ($ruleName in @("DcsWebguiAgent-SlotA", "DcsWebguiAgent-SlotB")) {
            $remote = Get-RuleRemoteAddress -RuleName $ruleName
            if (-not $remote -or $remote -eq "Any") { $open = $true } elseif (-not $scope) { $scope = $remote }
        }
        return [pscustomobject]@{
            Installed    = [bool]$service
            Status       = $(if ($service) { "$($service.Status)" } else { "" })
            Stored       = $stored
            Slot         = $slot
            GateScope    = $scope
            FirewallOpen = $open
        }
    }

    # the values the form starts from, the stored ones or the defaults of install.ps1
    function Get-Baseline {
        param($State)
        $port = 0
        if (-not [int]::TryParse("$($State.Stored["AGENT_PORT"])", [ref]$port) -or $port -lt 1) { $port = 4000 }
        $root = $State.Stored["DCS_SAVED_GAMES_ROOT"]
        if (-not $root) { $root = "$env:USERPROFILE\Saved Games" }
        return [pscustomobject]@{
            SavedGamesRoot  = $root
            Port            = $port
            ModDownloadsOff = ($State.Stored["AGENT_MOD_DOWNLOADS"] -eq "off")
            BindAddress     = [string]$State.Stored["AGENT_BIND_ADDRESS"]
            GateAddress     = $State.GateScope
            Token           = [string]$State.Stored["MISSION_AGENT_TOKEN"]
        }
    }

    # the token of the installed agent, from the service settings or the file the agent wrote
    function Get-CurrentToken {
        $pinned = ""
        if ($script:state) { $pinned = [string]$script:state.Stored["MISSION_AGENT_TOKEN"] }
        return Get-EffectiveToken -Pinned $pinned -FromFile (Read-AgentToken -InstallDir $InstallDir)
    }

    $LocalAddresses = @(Get-NetIPAddress -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress })
    $PackageVersion = Get-PackageVersion -Directory $ScriptDir

    # ---- the window ----

    # a high dpi screen would otherwise get a blurry bitmap of the window
    Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class InstallerDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
    [void][InstallerDpi]::SetProcessDPIAware()
    [System.Windows.Forms.Application]::EnableVisualStyles()

    $script:ui = @{}
    $script:running = $null
    $script:state = $null
    $script:baseline = $null
    $script:waitTokenTries = 0

    $form = New-Object System.Windows.Forms.Form
    $form.Text = "DCS Web GUI agent installer"
    $form.AutoScaleDimensions = New-Object System.Drawing.SizeF(96, 96)
    $form.AutoScaleMode = "Dpi"
    $form.ClientSize = New-Object System.Drawing.Size(720, 760)
    $form.MinimumSize = New-Object System.Drawing.Size(640, 640)
    $form.StartPosition = "CenterScreen"

    $layout = New-Object System.Windows.Forms.TableLayoutPanel
    $layout.Dock = "Fill"
    $layout.ColumnCount = 3
    $layout.Padding = New-Object System.Windows.Forms.Padding(12)
    [void]$layout.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle("AutoSize")))
    [void]$layout.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle("Percent", 100)))
    [void]$layout.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle("AutoSize")))
    $form.Controls.Add($layout)

    $tips = New-Object System.Windows.Forms.ToolTip

    # puts a control into the grid, spanning the given number of columns
    function Add-Cell {
        param($Control, [int]$Column, [int]$Row, [int]$Span = 1)
        $layout.Controls.Add($Control, $Column, $Row)
        $layout.SetColumnSpan($Control, $Span)
    }

    # makes a wrapping text label that spans the whole row
    function New-TextLabel {
        param([int]$Row, $Color)
        $label = New-Object System.Windows.Forms.Label
        $label.AutoSize = $true
        $label.MaximumSize = New-Object System.Drawing.Size(660, 0)
        $label.Margin = New-Object System.Windows.Forms.Padding(3, 3, 3, 6)
        if ($Color) { $label.ForeColor = $Color }
        Add-Cell $label 0 $Row 3
        return $label
    }

    # makes a checkbox that sits in the first column and a field that sits next to it
    function New-ToggleRow {
        param([int]$Row, [string]$Text, $Field)
        $box = New-Object System.Windows.Forms.CheckBox
        $box.Text = $Text
        $box.AutoSize = $true
        $box.Anchor = "Left"
        Add-Cell $box 0 $Row
        $Field.Anchor = "Left, Right"
        Add-Cell $Field 1 $Row 2
        return $box
    }

    # status block, then the warnings and errors
    $script:ui.Status = New-TextLabel 0 $null
    $script:ui.Package = New-TextLabel 1 ([System.Drawing.Color]::Firebrick)

    # saved games folder and port
    $folderLabel = New-Object System.Windows.Forms.Label
    $folderLabel.Text = "Saved Games folder"
    $folderLabel.AutoSize = $true
    $folderLabel.Anchor = "Left"
    Add-Cell $folderLabel 0 2
    $script:ui.Folder = New-Object System.Windows.Forms.TextBox
    $script:ui.Folder.Anchor = "Left, Right"
    Add-Cell $script:ui.Folder 1 2
    $script:ui.Browse = New-Object System.Windows.Forms.Button
    $script:ui.Browse.Text = "Browse..."
    $script:ui.Browse.AutoSize = $true
    Add-Cell $script:ui.Browse 2 2
    $tips.SetToolTip($script:ui.Folder, "The folder that holds the DCS instance folders, of the account DCS runs under")

    $portLabel = New-Object System.Windows.Forms.Label
    $portLabel.Text = "Port"
    $portLabel.AutoSize = $true
    $portLabel.Anchor = "Left"
    Add-Cell $portLabel 0 3
    $script:ui.Port = New-Object System.Windows.Forms.TextBox
    $script:ui.Port.Width = 80
    $script:ui.Port.Anchor = "Left"
    Add-Cell $script:ui.Port 1 3
    $tips.SetToolTip($script:ui.Port, "Must match the port in MISSION_AGENT_URL on the auth-gate side")

    # the options, a ticked box turns its field on
    $script:ui.Downloads = New-Object System.Windows.Forms.CheckBox
    $script:ui.Downloads.Text = "Allow mod downloads through the auth gate"
    $script:ui.Downloads.AutoSize = $true
    Add-Cell $script:ui.Downloads 0 4 3
    $tips.SetToolTip($script:ui.Downloads, "Unticked, the agent refuses to hand out a mod from the library, however the auth gate asks")

    $script:ui.Bind = New-Object System.Windows.Forms.ComboBox
    $script:ui.Bind.DropDownStyle = "DropDown"
    foreach ($address in $LocalAddresses) { [void]$script:ui.Bind.Items.Add($address) }
    $script:ui.BindBox = New-ToggleRow 5 "Bind to one address" $script:ui.Bind
    $tips.SetToolTip($script:ui.BindBox, "Unticked, the agent listens on every interface of this host")

    $script:ui.Gate = New-Object System.Windows.Forms.TextBox
    $script:ui.GateBox = New-ToggleRow 6 "Only accept this address" $script:ui.Gate
    $tips.SetToolTip($script:ui.GateBox, "The address of the auth gate, the firewall rules let nothing else in")

    $script:ui.Token = New-Object System.Windows.Forms.TextBox
    $script:ui.Token.UseSystemPasswordChar = $true
    $script:ui.TokenBox = New-ToggleRow 7 "Choose the token myself" $script:ui.Token
    $tips.SetToolTip($script:ui.TokenBox, "Unticked, the agent makes its own token on first start")

    $script:ui.Problems = New-TextLabel 8 ([System.Drawing.Color]::DarkOrange)

    # buttons
    $buttons = New-Object System.Windows.Forms.FlowLayoutPanel
    $buttons.AutoSize = $true
    $buttons.WrapContents = $true
    $buttons.Anchor = "Left, Right"
    Add-Cell $buttons 0 9 3
    foreach ($spec in @(
        @("Apply", "Install"), @("Uninstall", "Uninstall"), @("Start", "Start"), @("Stop", "Stop"),
        @("OpenLog", "Open log"), @("ShowToken", "Show token"), @("CopyToken", "Copy token")
    )) {
        $button = New-Object System.Windows.Forms.Button
        $button.Text = $spec[1]
        $button.AutoSize = $true
        $script:ui[$spec[0]] = $button
        $buttons.Controls.Add($button)
    }

    $script:ui.TokenView = New-Object System.Windows.Forms.TextBox
    $script:ui.TokenView.ReadOnly = $true
    $script:ui.TokenView.UseSystemPasswordChar = $true
    $script:ui.TokenView.Anchor = "Left, Right"
    Add-Cell $script:ui.TokenView 0 10 3

    $script:ui.Result = New-TextLabel 11 $null
    $script:ui.Result.Font = New-Object System.Drawing.Font($script:ui.Result.Font, [System.Drawing.FontStyle]::Bold)

    $script:ui.Log = New-Object System.Windows.Forms.TextBox
    $script:ui.Log.Multiline = $true
    $script:ui.Log.ReadOnly = $true
    $script:ui.Log.ScrollBars = "Vertical"
    $script:ui.Log.Font = New-Object System.Drawing.Font("Consolas", 9)
    $script:ui.Log.Dock = "Fill"
    Add-Cell $script:ui.Log 0 12 3

    # every row takes the height it needs, the log takes what is left
    $layout.RowCount = 13
    for ($i = 0; $i -lt 12; $i++) { [void]$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle("AutoSize"))) }
    [void]$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle("Percent", 100)))

    # ---- the form as data ----

    # the form fields as the object the logic functions take
    function Get-UiForm {
        return [pscustomobject]@{
            SavedGamesRoot    = $script:ui.Folder.Text
            Port              = $script:ui.Port.Text
            AllowModDownloads = $script:ui.Downloads.Checked
            BindEnabled       = $script:ui.BindBox.Checked
            BindAddress       = $script:ui.Bind.Text
            GateEnabled       = $script:ui.GateBox.Checked
            GateAddress       = $script:ui.Gate.Text
            TokenEnabled      = $script:ui.TokenBox.Checked
            Token             = $script:ui.Token.Text
        }
    }

    # fills every field from the baseline, used when the window opens and after a run
    function Set-UiForm {
        param($Baseline)
        $script:ui.Folder.Text = $Baseline.SavedGamesRoot
        $script:ui.Port.Text = "$($Baseline.Port)"
        $script:ui.Downloads.Checked = (-not $Baseline.ModDownloadsOff)
        $script:ui.BindBox.Checked = [bool]$Baseline.BindAddress
        $script:ui.Bind.Text = $Baseline.BindAddress
        $script:ui.GateBox.Checked = [bool]$Baseline.GateAddress
        $script:ui.Gate.Text = $Baseline.GateAddress
        $script:ui.TokenBox.Checked = [bool]$Baseline.Token
        $script:ui.Token.Text = $Baseline.Token
    }

    # ---- keeping the window in step with the form and the service ----

    # shows the service state, the slot and the package, and what is wrong with the package
    function Update-StatusBlock {
        $state = $script:state
        if ($state.Installed) {
            $slot = if ($state.Slot) { "slot $($state.Slot)" } else { "no active slot found" }
            $text = "Installed: service $ServiceName is $($state.Status), $slot. This package: version $PackageVersion."
            # branch: slot b means the agent updated itself, a reinstall brings the package's build back
            if ($state.Slot -eq "b") {
                $text += " The agent runs from slot b, it updated itself. Applying puts this package's version back until the next update."
            }
        } else {
            $text = "Not installed. This package: version $PackageVersion."
        }
        $script:ui.Status.Text = $text
        $problems = Get-PackageProblems -Directory $ScriptDir
        $script:ui.Package.Text = $(if ($problems) { "Missing next to the installer: $($problems -join ', '). Unpack the whole release zip." } else { "" })
        $script:ui.Apply.Text = $(if ($state.Installed) { "Apply changes" } else { "Install" })
    }

    # checks the form, shows errors and warnings and sets what can be clicked
    function Update-Validation {
        $uiForm = Get-UiForm
        $root = $uiForm.SavedGamesRoot.Trim()
        $exists = [bool]($root -and (Test-Path -LiteralPath $root))
        $errors = @(Test-FormState -Form $uiForm -FolderExists $exists -LocalAddresses $LocalAddresses)
        $hasInstances = [bool]($exists -and (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue))
        $warnings = @(Get-FormWarnings -Form $uiForm -HasInstanceFolders $hasInstances -FirewallWasOpen $script:state.FirewallOpen -LocalAddresses $LocalAddresses)

        $script:ui.Bind.Enabled = $script:ui.BindBox.Checked
        $script:ui.Gate.Enabled = $script:ui.GateBox.Checked
        $script:ui.Token.Enabled = $script:ui.TokenBox.Checked

        $lines = @($errors | ForEach-Object { "Error: $_" }) + @($warnings | ForEach-Object { "Note: $_" })
        $script:ui.Problems.Text = $lines -join "`r`n"
        $script:ui.Problems.ForeColor = $(if ($errors) { [System.Drawing.Color]::Firebrick } else { [System.Drawing.Color]::DarkOrange })

        $idle = -not $script:running
        $packageOk = -not (Get-PackageProblems -Directory $ScriptDir)
        $installed = $script:state.Installed
        $script:ui.Apply.Enabled = $idle -and $packageOk -and (-not $errors)
        $script:ui.Uninstall.Enabled = $idle -and $installed
        $script:ui.Start.Enabled = $idle -and $installed -and $script:state.Status -ne "Running"
        $script:ui.Stop.Enabled = $idle -and $installed -and $script:state.Status -eq "Running"
        $script:ui.OpenLog.Enabled = [bool](Test-Path "$InstallDir\agent.log")
        $hasToken = [bool](Get-CurrentToken)
        $script:ui.ShowToken.Enabled = $hasToken
        $script:ui.CopyToken.Enabled = $hasToken
    }

    # reads the installed state again, optionally refills the form, and refreshes the window
    function Update-All {
        param([bool]$Refill)
        $script:state = Get-InstalledState
        $script:baseline = Get-Baseline -State $script:state
        if ($Refill) { Set-UiForm -Baseline $script:baseline }
        Update-StatusBlock
        Update-Validation
    }

    # adds text to the log box, one line each
    function Add-LogLine {
        param([string]$Line)
        $script:ui.Log.AppendText($Line + "`r`n")
    }

    # ---- running a script as a child process ----

    # starts powershell with one script call, its output goes to the log box through the timer below
    function Start-ScriptRun {
        param([string]$Name, [string]$ScriptPath, $Parameters, [bool]$FreshInstall)
        $command = New-InstallCommand -ScriptPath $ScriptPath -Parameters $Parameters
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = $PowerShellExe
        $info.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $(ConvertTo-EncodedCommand $command)"
        $info.WorkingDirectory = $ScriptDir
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        # the child writes in the oem code page of this system, so umlauts in paths come through
        $oem = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
        $info.StandardOutputEncoding = $oem
        $info.StandardErrorEncoding = $oem

        $script:ui.Log.Clear()
        $script:ui.Result.Text = "Running $Name ..."
        $script:ui.Result.ForeColor = [System.Drawing.Color]::Black
        $process = New-Object System.Diagnostics.Process
        $process.StartInfo = $info
        [void]$process.Start()
        $script:running = @{
            Process = $process
            Name    = $Name
            Fresh   = $FreshInstall
            ErrorIsXml = $false
            OutTask = $process.StandardOutput.ReadLineAsync()
            ErrTask = $process.StandardError.ReadLineAsync()
        }
        $script:ui.Timer.Start()
        Update-Validation
    }

    # takes the finished lines of one stream, returns the next read task or null when the stream ended
    # an error stream that starts with the clixml marker is dropped whole, its text is on the output stream too
    function Read-StreamTask {
        param($Task, $Reader, [bool]$IsErrorStream)
        while ($Task -and $Task.IsCompleted) {
            $line = $Task.Result
            # branch: the stream ended
            if ($null -eq $line) { return $null }
            if ($IsErrorStream -and ($script:running.ErrorIsXml -or $line.StartsWith("#< CLIXML"))) {
                $script:running.ErrorIsXml = $true
            } else {
                $clean = Get-CleanLogLine $line
                if ($null -ne $clean) { Add-LogLine $clean }
            }
            $Task = $Reader.ReadLineAsync()
        }
        return $Task
    }

    # ends a run: result line, fresh state, and the token after a first install
    function Complete-Run {
        $run = $script:running
        $code = $run.Process.ExitCode
        $script:running = $null
        $script:ui.Timer.Stop()
        if ($code -eq 0) {
            $script:ui.Result.Text = "$($run.Name) done."
            $script:ui.Result.ForeColor = [System.Drawing.Color]::SeaGreen
        } else {
            $script:ui.Result.Text = "$($run.Name) failed, see the log."
            $script:ui.Result.ForeColor = [System.Drawing.Color]::Firebrick
        }
        Update-All -Refill $true
        # branch: a first install, the agent writes its token a moment after the service starts
        if ($code -eq 0 -and $run.Fresh) {
            $script:waitTokenTries = 20
            $script:ui.TokenTimer.Start()
        }
    }

    $script:ui.Timer = New-Object System.Windows.Forms.Timer
    $script:ui.Timer.Interval = 100
    $script:ui.Timer.Add_Tick({
        $run = $script:running
        if (-not $run) { return }
        $run.OutTask = Read-StreamTask $run.OutTask $run.Process.StandardOutput $false
        $run.ErrTask = Read-StreamTask $run.ErrTask $run.Process.StandardError $true
        # the run is over when both streams ended and the process is gone
        if (-not $run.OutTask -and -not $run.ErrTask -and $run.Process.HasExited) { Complete-Run }
    })

    $script:ui.TokenTimer = New-Object System.Windows.Forms.Timer
    $script:ui.TokenTimer.Interval = 500
    $script:ui.TokenTimer.Add_Tick({
        $script:waitTokenTries--
        $token = Get-CurrentToken
        if ($token) {
            $script:ui.TokenTimer.Stop()
            $script:ui.TokenView.Text = $token
            $script:ui.Result.Text = "Install done. Set the token below as MISSION_AGENT_TOKEN on the auth-gate side (Copy token)."
            Update-Validation
        } elseif ($script:waitTokenTries -le 0) {
            $script:ui.TokenTimer.Stop()
            $script:ui.Result.Text = "Install done. The agent has not written its token yet, press Show token in a moment."
        }
    })

    # ---- clicks ----

    foreach ($control in @($script:ui.Folder, $script:ui.Port, $script:ui.Bind, $script:ui.Gate, $script:ui.Token)) {
        $control.Add_TextChanged({ Update-Validation })
    }
    foreach ($control in @($script:ui.Downloads, $script:ui.BindBox, $script:ui.GateBox, $script:ui.TokenBox)) {
        $control.Add_CheckedChanged({ Update-Validation })
    }

    $script:ui.Browse.Add_Click({
        $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
        $dialog.Description = "Choose the Saved Games folder that holds the DCS instance folders"
        if (Test-Path -LiteralPath $script:ui.Folder.Text) { $dialog.SelectedPath = $script:ui.Folder.Text }
        if ($dialog.ShowDialog() -eq "OK") { $script:ui.Folder.Text = $dialog.SelectedPath }
    })

    $script:ui.Apply.Add_Click({
        $uiForm = Get-UiForm
        # branch: untick the restriction on a narrowed firewall, that opens the agent to everyone
        if ($script:baseline.GateAddress -and -not $uiForm.GateEnabled) {
            $answer = [System.Windows.Forms.MessageBox]::Show("The firewall rules accept only $($script:baseline.GateAddress) now. Open them to every source?", "Open the firewall", "YesNo", "Warning")
            if ($answer -ne "Yes") { return }
        }
        # branch: slot b, a reinstall replaces the self-updated agent with this package's build
        if ($script:state.Slot -eq "b") {
            $answer = [System.Windows.Forms.MessageBox]::Show("The agent runs from slot b, it updated itself. Applying puts this package's version back until the next update. Continue?", "Reinstall", "YesNo", "Warning")
            if ($answer -ne "Yes") { return }
        }
        $changes = Get-ChangedParameters -Form $uiForm -Baseline $script:baseline
        # the token is a secret, the log shows only that it is set
        $shown = ($changes.Keys | ForEach-Object { if ($_ -eq "MissionAgentToken") { "$_ (hidden)" } else { "$_ = $($changes[$_])" } }) -join "; "
        $fresh = -not $script:state.Installed
        Start-ScriptRun -Name $(if ($fresh) { "Install" } else { "Apply changes" }) -ScriptPath "$ScriptDir\install.ps1" -Parameters $changes -FreshInstall $fresh
        Add-LogLine $(if ($shown) { "install.ps1 with: $shown" } else { "install.ps1 with the stored values" })
    })

    $script:ui.Uninstall.Add_Click({
        $answer = [System.Windows.Forms.MessageBox]::Show("Remove the service, the install folder (with the token and the log) and the firewall rules?", "Uninstall", "YesNo", "Warning")
        if ($answer -ne "Yes") { return }
        Start-ScriptRun -Name "Uninstall" -ScriptPath "$ScriptDir\uninstall.ps1" -Parameters ([ordered]@{}) -FreshInstall $false
        $script:ui.TokenView.Clear()
    })

    $script:ui.Start.Add_Click({
        try { Start-Service -Name $ServiceName } catch { Show-Message "The service did not start: $($_.Exception.Message)" }
        Update-All -Refill $false
    })
    $script:ui.Stop.Add_Click({
        try { Stop-Service -Name $ServiceName -Force } catch { Show-Message "The service did not stop: $($_.Exception.Message)" }
        Update-All -Refill $false
    })
    $script:ui.OpenLog.Add_Click({ Start-Process -FilePath "notepad.exe" -ArgumentList "`"$InstallDir\agent.log`"" })

    $script:ui.ShowToken.Add_Click({
        # branch: first press shows the token, the next one hides it again
        if ($script:ui.TokenView.UseSystemPasswordChar) {
            $script:ui.TokenView.Text = Get-CurrentToken
            $script:ui.TokenView.UseSystemPasswordChar = $false
            $script:ui.ShowToken.Text = "Hide token"
        } else {
            $script:ui.TokenView.UseSystemPasswordChar = $true
            $script:ui.ShowToken.Text = "Show token"
        }
    })
    $script:ui.CopyToken.Add_Click({
        $token = Get-CurrentToken
        if ($token) { [System.Windows.Forms.Clipboard]::SetText($token) }
        $script:ui.Result.Text = "Token copied."
        $script:ui.Result.ForeColor = [System.Drawing.Color]::Black
    })

    # a run in progress holds the install folder, closing now would leave a half install
    $form.Add_FormClosing({
        param($sender, $e)
        if ($script:running) {
            $e.Cancel = $true
            Show-Message "A run is still going. Wait until it is done." "Information"
        }
    })

    # ---- open ----

    Update-All -Refill $true
    $form.Add_Shown({ [void]$form.Activate() })
    [void]$form.ShowDialog()
} catch {
    Show-Message "The installer stopped: $($_.Exception.Message)"
    exit 1
}
