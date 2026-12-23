#!/usr/bin/env pwsh
[CmdletBinding()]
param(
  [string]$OutputRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [string]$Domain = "",
  [string]$PublicIp = "",
  [string]$GiphyApiKey = "",
  [switch]$DisableTurn,
  [switch]$NonInteractive,
  [ValidateSet("Auto", "Docker", "Podman")]
  [string]$ContainerRuntime = "Auto"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-Ok {
  param([string]$Message)
  Write-Host "  [ok] $Message" -ForegroundColor Green
}

function Write-Warn {
  param([string]$Message)
  Write-Host "  [!]  $Message" -ForegroundColor Yellow
}

function Write-Bad {
  param([string]$Message)
  Write-Host "  [x]  $Message" -ForegroundColor Red
}

# True when two texts are the same, character for character. -eq, -ceq and -in
# skip characters nobody sees (a zero-width space, a soft hyphen, a byte-order
# mark), so a value from .env is compared with this, or with a pattern. In the
# same way IndexOf, StartsWith and EndsWith follow the PC's regional settings
# unless they are told Ordinal: under Thai settings IndexOf(' #') is always 0.
function Test-WabiSameText {
  param([AllowNull()][string]$One, [AllowNull()][string]$Other)
  return [string]::Equals($One, $Other, [System.StringComparison]::Ordinal)
}

function Read-TrimmedLine {
  param([string]$Prompt)
  return (Read-Host $Prompt).Trim()
}

function Confirm-DefaultYes {
  param([string]$Prompt)
  $value = Read-TrimmedLine $Prompt
  if ([string]::IsNullOrWhiteSpace($value)) {
    return $true
  }
  return $value -match '^(?i:y|yes)$'
}

function Normalize-DomainValue {
  param([string]$Value)

  $next = if ($null -eq $Value) { "" } else { $Value.Trim().ToLowerInvariant() }
  if ([string]::IsNullOrWhiteSpace($next) -or $next -eq "no" -or $next -eq "n" -or $next -eq "localhost") {
    return ""
  }

  if ($next.StartsWith("https://", [System.StringComparison]::Ordinal)) {
    $next = $next.Substring(8)
  } elseif ($next.StartsWith("http://", [System.StringComparison]::Ordinal)) {
    $next = $next.Substring(7)
  }

  $slashIndex = $next.IndexOf("/", [System.StringComparison]::Ordinal)
  if ($slashIndex -ge 0) {
    $next = $next.Substring(0, $slashIndex)
  }

  if ($next -match '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$') {
    return $next
  }

  return $null
}

function Get-DetectedPublicIp {
  try {
    $client = New-Object System.Net.WebClient
    try {
      $client.Headers["User-Agent"] = "WabiSetup"
      $candidate = $client.DownloadString("https://api.ipify.org").Trim()
      if ($candidate -match '^\d{1,3}(\.\d{1,3}){3}$') {
        return $candidate
      }
    } finally {
      $client.Dispose()
    }
  } catch {
  }

  return $null
}

function New-SecretBase64 {
  param([int]$Length = 32)

  $bytes = New-Object byte[] $Length
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }

  return [Convert]::ToBase64String($bytes)
}

function Ensure-ProjectLayout {
  param([string]$Root)

  if (-not (Test-Path (Join-Path $Root "docker-compose.yml"))) {
    throw "Can't find docker-compose.yml in $Root"
  }

  if (-not (Test-Path (Join-Path $Root "frontend"))) {
    throw "Can't find frontend/ in $Root"
  }
}

function Get-ContainerRuntimeInfo {
  param([string]$Preference = "Auto")

  $normalizedPreference = if ([string]::IsNullOrWhiteSpace($Preference)) { "auto" } else { $Preference.Trim().ToLowerInvariant() }

  $candidates = switch ($normalizedPreference) {
    "docker" { @("docker", "docker-compose") }
    "podman" { @("podman", "podman-compose") }
    "auto" { @("docker", "podman", "docker-compose", "podman-compose") }
    default { throw "Invalid ContainerRuntime '$Preference'. Use Auto, Docker, or Podman." }
  }

  foreach ($candidate in $candidates) {
    switch ($candidate) {
      "docker" {
        if (Get-Command docker -ErrorAction SilentlyContinue) {
          try {
            $null = & docker compose version
            return @{
              EngineCommand = "docker"
              EngineLabel = "Docker"
              ComposeCommand = @("docker", "compose")
              ComposeDisplay = "docker compose"
            }
          } catch {
          }
        }
      }
      "podman" {
        if (Get-Command podman -ErrorAction SilentlyContinue) {
          try {
            $null = & podman compose version
            return @{
              EngineCommand = "podman"
              EngineLabel = "Podman"
              ComposeCommand = @("podman", "compose")
              ComposeDisplay = "podman compose"
            }
          } catch {
          }
        }
      }
      "docker-compose" {
        if (Get-Command docker-compose -ErrorAction SilentlyContinue) {
          try {
            $null = & docker-compose version
            return @{
              EngineCommand = "docker"
              EngineLabel = "Docker"
              ComposeCommand = @("docker-compose")
              ComposeDisplay = "docker-compose"
            }
          } catch {
          }
        }
      }
      "podman-compose" {
        if (Get-Command podman-compose -ErrorAction SilentlyContinue) {
          try {
            $null = & podman-compose version
            return @{
              EngineCommand = "podman"
              EngineLabel = "Podman"
              ComposeCommand = @("podman-compose")
              ComposeDisplay = "podman-compose"
            }
          } catch {
          }
        }
      }
    }
  }

  if ($normalizedPreference -eq "docker") {
    throw "Docker Compose was requested, but 'docker compose' or 'docker-compose' is not available."
  }
  if ($normalizedPreference -eq "podman") {
    throw "Podman Compose was requested, but 'podman compose' or 'podman-compose' is not available."
  }

  throw "No supported container runtime was found. Install Docker Desktop or Podman Desktop, or rerun with -ContainerRuntime Docker|Podman."
}

# The value of a .env line as compose and the server read it. This follows how
# Docker Compose reads .env (compose-go dotenv/parser.go); it was not checked
# against Compose here. Leading blanks are dropped. A value that starts with a
# quote is the text up to the matching closing quote, and anything after that
# quote is ignored. An unquoted value is cut at the first " #" (a space, then
# '#'), then trimmed; a tab before '#' does not start a comment. A missing line
# gives "".
function ConvertFrom-EnvValue {
  param([AllowNull()][string]$Value)
  if ($null -eq $Value) { return "" }
  $text = $Value.TrimStart()
  if ($text.Length -ge 2 -and ($text[0] -eq [char]'"' -or $text[0] -eq [char]"'")) {
    $close = $text.IndexOf($text[0], 1)
    if ($close -gt 0) { return $text.Substring(1, $close - 1) }
  }
  $comment = $text.IndexOf(' #', [System.StringComparison]::Ordinal)
  if ($comment -ge 0) { $text = $text.Substring(0, $comment) }
  return $text.Trim()
}

# False when podman-compose may read another value than ConvertFrom-EnvValue
# gives (checked with python-dotenv 1.2.4, which it uses): there any blank before
# '#' starts a comment, a tab and one right after '=' too, ${NAME} is replaced
# inside single quotes too, a CR ends the line, and a line with other text after
# its closing quote is not read at all.
function Test-WabiPodmanReadsSame {
  param([string]$Value)
  if ($Value.Contains("`r")) { return $false }
  $text = $Value.TrimStart()
  if ($text.Length -ge 2 -and ($text[0] -eq [char]'"' -or $text[0] -eq [char]"'")) {
    $close = $text.IndexOf($text[0], 1)
    if ($close -gt 0) {
      if ($text[0] -eq [char]"'" -and $text.Substring(0, $close).Contains('${')) { return $false }
      return $text.Substring($close + 1) -cmatch '^\s*(?:#.*)?$'
    }
  }
  return Test-WabiSameText (ConvertFrom-EnvValue $Value) ([regex]::Replace($Value, '\s+#.*$', '').Trim())
}

# A file is held as "byte text": one character for each byte (code page 28591),
# so a line this script does not change goes back byte for byte, whatever
# encoding it was saved in. A value is judged as UTF-8, as Compose and the server
# read it. All signs that have a meaning in .env are the same in both.
function ConvertTo-WabiByteText {
  param([string]$Text)
  return [System.Text.Encoding]::GetEncoding(28591).GetString([System.Text.Encoding]::UTF8.GetBytes($Text))
}

function ConvertFrom-WabiByteText {
  param([string]$ByteText)
  return [System.Text.Encoding]::UTF8.GetString([System.Text.Encoding]::GetEncoding(28591).GetBytes($ByteText))
}

# The byte text of a file, without a byte-order mark. A file saved as UTF-16 (as
# the > of Windows PowerShell does) becomes UTF-8 here; Compose cannot read UTF-16.
function Read-WabiByteText {
  param([string]$Path)
  $bytes = [System.IO.File]::ReadAllBytes($Path)
  if (Test-WabiUtf16 $bytes) { return ConvertTo-WabiByteText ([System.IO.File]::ReadAllText($Path)) }
  $skip = 0
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $skip = 3 }
  return [System.Text.Encoding]::GetEncoding(28591).GetString($bytes, $skip, $bytes.Length - $skip)
}

# True when a file starts with the byte-order mark of UTF-16.
function Test-WabiUtf16 {
  param([byte[]]$Bytes)
  return $Bytes.Length -ge 2 -and (($Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) -or ($Bytes[0] -eq 0xFE -and $Bytes[1] -eq 0xFF))
}

# How many lines the entry that starts on this line takes. Compose lets a quoted
# value run on until its closing quote, over as many lines as it takes; a quote
# after a backslash does not close it. A quote that is never closed counts as one
# line: Compose refuses such a file, and podman-compose skips only that line.
function Get-WabiEnvEntryLength {
  param([string[]]$Lines, [int]$Index)
  $open = [regex]::Match($Lines[$Index], '^\s*(?:export\s+)?[\w.\-\[\]]+\s*[=:]\s*(["''])')
  if (-not $open.Success) { return 1 }
  $quote = $open.Groups[1].Value
  $closing = '^(?:\\.|[^\\' + $quote + '])*' + $quote
  $rest = $Lines[$Index].Substring($open.Length)
  for ($next = $Index + 1; $true; $next++) {
    if ([regex]::IsMatch($rest, $closing)) { return $next - $Index }
    if ($next -ge $Lines.Count) { return 1 }
    $rest = $Lines[$next]
  }
}

# The operator's note after a value, "# ..." with the blanks before it, or "" when
# there is none. $Value is the byte text after the first '='. After a closing
# quote any '#' starts a note; without quotes Compose starts one at the first
# " #". The note can follow an unquoted value: there is a space before its '#'.
function Get-WabiEnvNote {
  param([string]$Value)
  $quoted = [regex]::Match($Value, '^\s*(["''])(?:\\.|(?!\1)[^\\])*\1(?<rest>.*)$')
  if ($quoted.Success) {
    $note = [regex]::Match($quoted.Groups['rest'].Value, '^([ \t]*?) ?(#.*)$')
    if ($note.Success) { return $note.Groups[1].Value + ' ' + $note.Groups[2].Value }
    return ""
  }
  return [regex]::Match($Value, '[ \t]* #.*$').Value
}

# Every line of a .env file as an object with Raw (the line as byte text), End
# (its own line end, or "" at the end of the file), Name and Value (the text after
# the first '=', before ConvertFrom-EnvValue). As for Compose, a line ends at an
# LF; a CR before it belongs to the line end, and any other CR to the line. A
# line is named the way Compose names it: optional leading blanks, an optional
# "export ", the name, optional blanks, then '='. Comment lines and blank lines
# get no Name. OtherName is the key of a line
# written without '=': Compose also reads 'NAME: value', and takes the value of
# a bare NAME from the environment it runs in, while podman-compose reads
# neither. Such a line has no Name and no Value: it is noticed, never read.
# LineCount is the number of lines the entry takes (see Get-WabiEnvEntryLength). The
# lines after its first one are text inside quotes: they get no Name and no
# OtherName, whatever they look like. Such an entry is never edited.
# PodmanDiffers is true for a value podman-compose may read differently; it is
# looked at only when Podman runs the stack ($Podman).
# The path must be a full one.
function Read-WabiEnvLines {
  param([string]$Path, [bool]$Podman = $false)
  $pieces = @([regex]::Matches((Read-WabiByteText $Path), '([^\n]*?)(\r?\n|\z)') | Where-Object { $_.Length -gt 0 })
  $lines = @($pieces | ForEach-Object { ConvertFrom-WabiByteText $_.Groups[1].Value })
  $inside = 0
  for ($index = 0; $index -lt $lines.Count; $index++) {
    $line = $lines[$index]
    $raw = $pieces[$index].Groups[1].Value
    $end = $pieces[$index].Groups[2].Value
    if ($inside -gt 0) {
      $inside -= 1
      [pscustomobject]@{ Raw = $raw; End = $end; Name = $null; Value = $null; OtherName = $null; PodmanDiffers = $false; LineCount = 1 }
      continue
    }
    $length = Get-WabiEnvEntryLength $lines $index
    $inside = $length - 1
    $match = [regex]::Match($line, '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$')
    if ($match.Success) {
      $value = $match.Groups[2].Value
      $differs = $Podman -and -not (Test-WabiPodmanReadsSame $value)
      [pscustomobject]@{ Raw = $raw; End = $end; Name = $match.Groups[1].Value; Value = $value; OtherName = $null; PodmanDiffers = $differs; LineCount = $length }
    } else {
      $other = [regex]::Match($line, '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::.*)?$')
      $otherName = if ($other.Success) { $other.Groups[1].Value } else { $null }
      [pscustomobject]@{ Raw = $raw; End = $end; Name = $null; Value = $null; OtherName = $otherName; PodmanDiffers = $false; LineCount = $length }
    }
  }
}

# The lines of a template here-string: Name and Value for a NAME=value line,
# Name $null for any other line. Text is the line as written.
function ConvertFrom-WabiEnvTemplate {
  param([string]$Text)
  foreach ($line in ($Text -split "`r?`n")) {
    $match = [regex]::Match($line, '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$')
    if ($match.Success) {
      [pscustomobject]@{ Name = $match.Groups[1].Value; Value = $match.Groups[2].Value; Text = $line }
    } else {
      [pscustomobject]@{ Name = $null; Value = $null; Text = $line }
    }
  }
}

# An ordinal (case-sensitive) dictionary of name -> value, as Compose and the
# server read names. PowerShell's own hashtables ignore case.
function New-WabiOrdinalMap {
  param($Source)
  $map = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::Ordinal)
  if ($null -ne $Source) {
    foreach ($key in @($Source.Keys)) { $map[[string]$key] = [string]$Source[$key] }
  }
  return ,$map
}

# Works out the new text of one .env-style file (Text, as byte text); writes
# nothing.
#  Answers:  values that follow this run. An existing line gets the new value in
#            place (everything before its '=' stays, and so does a note after
#            the value); a missing key is appended.
#            A key on more than one line: none of its lines changes (Repeated).
#  Defaults: appended only when no line has that name; never changes a value.
#  Drop:     names the relay logic leaves out this run; the line goes only when
#            the name is on exactly one line.
#  Retired:  names whose lines always go.
# A key whose last line is written without '=' (OtherName in Read-WabiEnvLines) is
# there, but not in a form this script reads: nothing is added, changed or left
# out for it (OtherForm). An added line would win over the operator's own.
# A quoted value that runs over several lines is never changed or left out either
# (ManyLines): with only its first line gone, Compose refuses the whole file.
# Every other line stays as it was, byte for byte, line end included, in place. An
# added line ends the way the file's lines do. FromUtf16 says that the file was
# saved as UTF-16: Text is UTF-8, and the file is written again for that alone.
# Layout (template lines in their order) gives the whole text of a missing file
# and the order of appended keys.
function Get-WabiEnvKeysPlan {
  param(
    [string]$Path,
    [string]$Label,
    [object[]]$Layout,
    $Answers,
    $Defaults,
    [string[]]$Drop = @(),
    [string[]]$Retired = @()
  )
  $answerMap = New-WabiOrdinalMap $Answers
  $defaultMap = New-WabiOrdinalMap $Defaults
  $dropSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($name in @($Drop)) { if ($name) { [void]$dropSet.Add($name) } }
  $retiredSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($name in @($Retired)) { if ($name) { [void]$retiredSet.Add($name) } }

  # Keys in the order a new file has them.
  $order = [System.Collections.Generic.List[string]]::new()
  foreach ($entry in @($Layout)) {
    if ($null -ne $entry.Name -and -not $order.Contains($entry.Name)) { $order.Add($entry.Name) }
  }
  foreach ($name in @($answerMap.Keys) + @($defaultMap.Keys)) {
    if (-not $order.Contains($name)) { $order.Add($name) }
  }

  $newText = New-Object System.Text.StringBuilder
  $changes = [System.Collections.Generic.List[object]]::new()
  $repeated = [System.Collections.Generic.List[object]]::new()
  $otherForm = [System.Collections.Generic.List[string]]::new()
  $manyLines = [System.Collections.Generic.List[string]]::new()
  $exists = Test-Path -LiteralPath $Path -PathType Leaf

  if (-not $exists) {
    $newLines = [System.Collections.Generic.List[string]]::new()
    foreach ($entry in @($Layout)) {
      if ($null -eq $entry.Name) { $newLines.Add($entry.Text); continue }
      if ($answerMap.ContainsKey($entry.Name)) { $value = $answerMap[$entry.Name] }
      elseif ($defaultMap.ContainsKey($entry.Name)) { $value = $defaultMap[$entry.Name] }
      else { continue }
      $newLines.Add("$($entry.Name)=$value")
    }
    foreach ($name in $order) {
      if (-not (@($Layout) | Where-Object { $_.Name -ceq $name })) {
        $value = if ($answerMap.ContainsKey($name)) { $answerMap[$name] } else { $defaultMap[$name] }
        $newLines.Add("$name=$value")
      }
    }
    return [pscustomobject]@{
      Path = $Path; Label = $Label; Exists = $false; Differs = $true; FromUtf16 = $false
      Text = ConvertTo-WabiByteText (($newLines.ToArray() -join [Environment]::NewLine) + [Environment]::NewLine)
      Changes = $changes.ToArray(); Repeated = $repeated.ToArray(); OtherForm = $otherForm.ToArray(); ManyLines = $manyLines.ToArray(); Copy = $null
    }
  }

  $oldText = Read-WabiByteText $Path
  $newLine = if ($oldText.Contains("`r`n")) { "`r`n" } else { "`n" }
  $endsWithNewLine = ($oldText.Length -eq 0) -or $oldText.EndsWith("`n", [System.StringComparison]::Ordinal)
  $entries = @(Read-WabiEnvLines $Path)
  $count = New-Object 'System.Collections.Generic.Dictionary[string,int]' ([System.StringComparer]::Ordinal)
  $otherLast = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($entry in $entries) {
    if ($null -ne $entry.OtherName) { [void]$otherLast.Add($entry.OtherName) }
    if ($null -eq $entry.Name) { continue }
    [void]$otherLast.Remove($entry.Name)
    if ($count.ContainsKey($entry.Name)) { $count[$entry.Name] += 1 } else { $count[$entry.Name] = 1 }
  }
  foreach ($name in @($order) + @($Retired)) { if ($name -and $otherLast.Contains($name)) { $otherForm.Add($name) } }
  $removedNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($entry in $entries) {
    $name = $entry.Name
    if ($null -eq $name) { [void]$newText.Append($entry.Raw + $entry.End); continue }
    if ($otherLast.Contains($name) -and -not $retiredSet.Contains($name)) { [void]$newText.Append($entry.Raw + $entry.End); continue }
    if ($entry.LineCount -gt 1 -and ($retiredSet.Contains($name) -or $dropSet.Contains($name) -or $answerMap.ContainsKey($name))) {
      if (-not $manyLines.Contains($name)) { $manyLines.Add($name) }
      [void]$newText.Append($entry.Raw + $entry.End)
      continue
    }
    if ($retiredSet.Contains($name) -or ($dropSet.Contains($name) -and $count[$name] -eq 1)) {
      if ($removedNames.Add($name)) {
        $changes.Add([pscustomobject]@{ Name = $name; Old = (ConvertFrom-EnvValue $entry.Value); New = $null })
      }
      continue
    }
    if ($answerMap.ContainsKey($name)) {
      if ($count[$name] -gt 1) {
        if (-not (@($repeated) | Where-Object { $_.Name -ceq $name })) {
          $repeated.Add([pscustomobject]@{ Name = $name; Count = $count[$name] })
        }
        [void]$newText.Append($entry.Raw + $entry.End)
        continue
      }
      $oldValue = ConvertFrom-EnvValue $entry.Value
      $newValue = $answerMap[$name]
      if (Test-WabiSameText $oldValue $newValue) {
        [void]$newText.Append($entry.Raw + $entry.End)
      } else {
        # Keep what comes before the value: leading blanks, "export ", the name and '='.
        $start = $entry.Raw.IndexOf('=', [System.StringComparison]::Ordinal) + 1
        [void]$newText.Append($entry.Raw.Substring(0, $start) + (ConvertTo-WabiByteText $newValue) +
          (Get-WabiEnvNote $entry.Raw.Substring($start)) + $entry.End)
        $changes.Add([pscustomobject]@{ Name = $name; Old = $oldValue; New = $newValue })
      }
      continue
    }
    [void]$newText.Append($entry.Raw + $entry.End)
  }
  foreach ($name in $order) {
    if ($count.ContainsKey($name) -or $otherLast.Contains($name)) { continue }
    if ($answerMap.ContainsKey($name)) { $value = $answerMap[$name] }
    elseif ($defaultMap.ContainsKey($name)) { $value = $defaultMap[$name] }
    else { continue }
    if ($newText.Length -gt 0 -and -not $newText.ToString().EndsWith("`n", [System.StringComparison]::Ordinal)) { [void]$newText.Append($newLine) }
    [void]$newText.Append((ConvertTo-WabiByteText "$name=$value") + $newLine)
    $changes.Add([pscustomobject]@{ Name = $name; Old = $null; New = $value })
  }

  # A file without a line end after its last line still has none.
  $text = $newText.ToString()
  if (-not $endsWithNewLine) { $text = [regex]::Replace($text, '\r?\n\z', '') }
  $fromUtf16 = Test-WabiUtf16 ([System.IO.File]::ReadAllBytes($Path))
  return [pscustomobject]@{
    Path = $Path; Label = $Label; Exists = $true; FromUtf16 = $fromUtf16
    Differs = $fromUtf16 -or -not (Test-WabiSameText $oldText $text)
    Text = $text
    Changes = $changes.ToArray(); Repeated = $repeated.ToArray(); OtherForm = $otherForm.ToArray(); ManyLines = $manyLines.ToArray(); Copy = $null
  }
}

# Works out the new text of a file that is written whole (the Caddyfile).
function Get-WabiWholeFilePlan {
  param([string]$Path, [string]$Label, [string]$Text)
  $newLines = @($Text -split "`r?`n")
  $exists = Test-Path -LiteralPath $Path -PathType Leaf
  $oldText = if ($exists) { [System.IO.File]::ReadAllText($Path) } else { "" }
  $newLine = if (-not $exists) { [Environment]::NewLine } elseif ($oldText.Contains("`r`n")) { "`r`n" } else { "`n" }
  $newText = $newLines -join $newLine
  if ($oldText.Length -eq 0 -or $oldText.EndsWith("`n", [System.StringComparison]::Ordinal)) { $newText += $newLine }
  return [pscustomobject]@{
    Path = $Path; Label = $Label; Exists = $exists; FromUtf16 = $false
    Differs = -not ($exists -and (Test-WabiSameLines ([System.IO.File]::ReadAllLines($Path)) $newLines))
    Text = ConvertTo-WabiByteText $newText
    Changes = @(); Repeated = @(); OtherForm = @(); ManyLines = @(); Copy = $null
  }
}

# The same lines in the same order; a byte-order mark and line-break style do not count.
function Test-WabiSameLines {
  param([string[]]$Old, [string[]]$New)
  $Old = @($Old); $New = @($New)
  if ($Old.Count -ne $New.Count) { return $false }
  for ($i = 0; $i -lt $Old.Count; $i++) {
    if (-not [string]::Equals($Old[$i], $New[$i], [System.StringComparison]::Ordinal)) { return $false }
  }
  return $true
}

# Puts these bytes in an open file in place of what it holds, and waits until
# the disk has them.
function Write-WabiOpenFile {
  param([System.IO.FileStream]$Stream, [byte[]]$Bytes)
  $Stream.Position = 0
  $Stream.Write($Bytes, 0, $Bytes.Length)
  $Stream.SetLength($Bytes.Length)
  $Stream.Flush($true)
}

# Deletes a file this run made. True when it is gone. A copy of a read-only file
# is read-only too, and Windows does not delete such a file.
function Remove-WabiOwnFile {
  param([string]$Path)
  try {
    [System.IO.File]::SetAttributes($Path, [System.IO.FileAttributes]::Normal)
    [System.IO.File]::Delete($Path)
    return $true
  } catch {
    return (Get-WabiPathPresence $Path) -eq 'no'
  }
}

# Writes every changed file, or leaves all of them as they were.
#  1. A copy of each file that will change is saved. A copy is never overwritten.
#  2. Every file is opened for writing before the first one is changed, so a file
#     that is read-only, or that another program has open, stops the run early.
#  3. $BeforeWrite runs: what the operator must know before anything changes.
#  4. The files are written, in the order given. When that fails (a full disk),
#     the old text goes back into each file.
# When nothing changed after all, this run's copies are deleted again. The files
# are written in place, not swapped for new ones: a link stays a link, and the
# owner and the permissions stay.
function Save-WabiPlannedFiles {
  param([object[]]$Plans, [scriptblock]$BeforeWrite)
  $stamp = [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
  $changing = @(@($Plans) | Where-Object { $_.Differs })
  $openFiles = [System.Collections.Generic.List[object]]::new()
  $notRestored = [System.Collections.Generic.List[object]]::new()
  $leftBehind = [System.Collections.Generic.List[string]]::new()
  $doing = ""
  $failure = $null
  $finished = $false
  try {
    foreach ($plan in $changing) {
      if (-not $plan.Exists) { continue }
      $copy = "$($plan.Path).bak-$stamp"
      $next = 2
      while (Test-Path -LiteralPath $copy) {
        $copy = "$($plan.Path).bak-$stamp-$next"
        $next += 1
      }
      $doing = "save a copy of $($plan.Label) as $($plan.Label)$($copy.Substring($plan.Path.Length))"
      $plan.Copy = $copy
      [System.IO.File]::Copy($plan.Path, $copy, $false)
    }
    foreach ($plan in $changing) {
      $doing = "write $($plan.Label)"
      $file = [pscustomobject]@{
        Plan = $plan; Stream = $null; Old = [byte[]]@(); Touched = $false
        Fresh = (Get-WabiPathPresence $plan.Path) -eq 'no'
      }
      if ($plan.Exists) { $file.Old = [System.IO.File]::ReadAllBytes($plan.Copy) }
      # The 1 turns the stream's own buffer off, so a failed write is not tried again later.
      $file.Stream = [System.IO.FileStream]::new($plan.Path, [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read, 1)
      $openFiles.Add($file)
    }
    if ($null -ne $BeforeWrite) {
      $doing = "prepare the folders the server uses"
      & $BeforeWrite
    }
    foreach ($file in $openFiles) {
      $doing = "write $($file.Plan.Label)"
      $file.Touched = $true
      Write-WabiOpenFile $file.Stream ([System.Text.Encoding]::GetEncoding(28591).GetBytes($file.Plan.Text))
    }
    $finished = $true
  } catch {
    $failure = $_.Exception.GetBaseException().Message
  } finally {
    # Also when the operator stops the script with Ctrl+C.
    foreach ($file in $openFiles) {
      if ($file.Touched -and -not $finished) {
        try { Write-WabiOpenFile $file.Stream $file.Old } catch { $notRestored.Add($file.Plan) }
      }
      try { $file.Stream.Dispose() } catch { }
      if ($file.Fresh -and -not $finished) {
        if (-not (Remove-WabiOwnFile $file.Plan.Path)) { $leftBehind.Add($file.Plan.Label) }
      }
    }
    if (-not $finished) {
      foreach ($plan in $changing) {
        if ($null -eq $plan.Copy -or $notRestored.Contains($plan)) { continue }
        if (-not (Remove-WabiOwnFile $plan.Copy)) { $leftBehind.Add("$($plan.Label)$($plan.Copy.Substring($plan.Path.Length))") }
      }
    }
  }
  if ($finished) { return }
  $after = "No file was changed. Check that the file is not read-only or open in another program and that the disk has room, and run this script again."
  if ($notRestored.Count -gt 0) {
    $after = "This script could not put every file back as it was. " + (@($notRestored | ForEach-Object {
      if ($null -eq $_.Copy) { "Delete $($_.Label)." }
      else { "The old text of $($_.Label) is in $($_.Label)$($_.Copy.Substring($_.Path.Length)): put it back from there before you start the server." }
    }) -join ' ')
  }
  if ($leftBehind.Count -gt 0) {
    $after += " It made these and could not delete them: $($leftBehind -join ', '). Delete them yourself; a copy of .env holds your secrets."
  }
  throw "Could not ${doing}: $failure $after"
}

# A value of .env as a message shows it. A line that ran into the next one may
# hold a key, so a value with a blank or a '=' in it is not shown.
function Get-WabiShownText {
  param([string]$Value, [string]$Instead)
  if ($Value -match '[\s=]') { return $Instead }
  return $Value
}

# What a run did to one file, for the operator. Never prints a secret: values
# are shown only for the names in $ShowValues.
function Write-WabiPlanReport {
  param($Plan, [bool]$HoldsSecrets, [string[]]$ShowValues = @())
  if (-not $Plan.Differs) {
    Write-Ok "$($Plan.Label) (unchanged)"
  } elseif (-not $Plan.Exists) {
    Write-Ok "$($Plan.Label) (new)"
  } else {
    Write-Ok $Plan.Label
    $copyName = "$($Plan.Label)$($Plan.Copy.Substring($Plan.Path.Length))"
    if ($HoldsSecrets) {
      Write-Host "  Saved a copy of the old $($Plan.Label) as $copyName (it holds your secrets; delete it when you no longer need it)."
    } else {
      Write-Host "  Saved a copy of the old $($Plan.Label) as $copyName."
    }
    if ($Plan.FromUtf16) {
      Write-Host "  $($Plan.Label) was saved as UTF-16; this script saved it as UTF-8, which Compose reads."
    }
    if (@($Plan.Changes).Count -gt 0) {
      Write-Host "  Changed in $($Plan.Label):"
      foreach ($change in @($Plan.Changes)) {
        if ($ShowValues -ccontains $change.Name) {
          $old = if ($null -eq $change.Old) { "(not set)" } else { Get-WabiShownText "'$($change.Old)'" "(not shown)" }
          $new = if ($null -eq $change.New) { "(removed)" } else { Get-WabiShownText "'$($change.New)'" "(not shown)" }
          Write-Host "    $($change.Name): $old -> $new"
        } elseif ($null -eq $change.New) {
          Write-Host "    $($change.Name) (removed)"
        } elseif ($null -eq $change.Old) {
          Write-Host "    $($change.Name) (added)"
        } else {
          Write-Host "    $($change.Name)"
        }
      }
    }
  }
  foreach ($repeated in @($Plan.Repeated)) {
    Write-Warn "$($repeated.Name) is on $($repeated.Count) lines in $($Plan.Label); this script changed none of them."
  }
  foreach ($name in @($Plan.ManyLines)) {
    Write-Warn "$name in $($Plan.Label) runs over several lines; this script changed none of them. Write it on one line if this script should keep it up to date."
  }
  foreach ($name in @($Plan.OtherForm)) {
    Write-Warn "$name in $($Plan.Label) is written without '=' (as '${name}: value', or only the name). This script changed no $name line and added none. Write it as $name=value."
  }
}

# False when ConvertFrom-EnvValue may not give what Compose gives for a .env
# value (the text after '='): Compose replaces $NAME and ${NAME} in unquoted and
# double-quoted values, reads a backslash inside quotes as an escape, and a
# quote that is never closed does not end at the line's end. This follows
# compose-go's dotenv parser and was not checked against Compose here.
function Test-WabiEnvValuePlain {
  param([AllowNull()][string]$Value)
  if ($null -eq $Value) { return $true }
  $text = $Value.TrimStart()
  if ($text.Length -eq 0) { return $true }
  if ($text[0] -eq [char]'"' -or $text[0] -eq [char]"'") {
    $close = $text.IndexOf($text[0], 1)
    if ($close -lt 1) { return $false }
    $inner = $text.Substring(1, $close - 1)
    if ($inner.Contains('\')) { return $false }
    return ($text[0] -eq [char]"'") -or (-not $inner.Contains('$'))
  }
  $comment = $text.IndexOf(' #', [System.StringComparison]::Ordinal)
  if ($comment -ge 0) { $text = $text.Substring(0, $comment) }
  return -not $text.Contains('$')
}

# How many NAME= lines of .env carry one name, and the value of the last one as
# Compose reads it ("" when there is none): Compose uses the last line of a
# name. Raw is that line as written. Plain is false when this script cannot be sure of that reading: see
# Test-WabiEnvValuePlain, and PodmanDiffers in Read-WabiEnvLines.
# OtherForm is true when the last line that names the key has no '=' (OtherName
# in Read-WabiEnvLines), so Value may not be what Compose reads. ManyLines is true
# when the last value runs over several lines; it is never plain then. Sure is
# true when nothing stands in the way; Why says what does, for a message.
function Get-WabiEnvKeyLines {
  param([object[]]$Entries, [string]$Name)
  $count = 0
  $last = $null
  $raw = ""
  $differs = $false
  $otherForm = $false
  $manyLines = $false
  foreach ($entry in @($Entries)) {
    if ($null -eq $entry) { continue }
    if ($null -ne $entry.OtherName -and $entry.OtherName -ceq $Name) {
      $otherForm = $true
    } elseif ($null -ne $entry.Name -and $entry.Name -ceq $Name) {
      $count += 1
      $last = $entry.Value
      $raw = $entry.Raw
      $differs = $entry.PodmanDiffers
      $manyLines = $entry.LineCount -gt 1
      $otherForm = $false
    }
  }
  $plain = (Test-WabiEnvValuePlain $last) -and -not ($differs -or $manyLines)
  $why = ""
  if ($otherForm) { $why = "it has no '=' (Compose also reads 'NAME: value', and a bare NAME from its own environment)" }
  elseif ($manyLines) { $why = "it runs over several lines" }
  elseif ($differs) { $why = "Podman and Docker read it differently (a tab before '#', a '#' right after the blank behind '=', a `${NAME} inside single quotes, a line end of the wrong kind, or text after a closing quote)" }
  elseif (-not $plain) { $why = "it has a `$, a backslash inside quotes or a quote that is not closed (Compose may replace `$NAME or read the backslash as an escape)" }
  return [pscustomobject]@{
    Name = $Name
    Count = $count
    Value = (ConvertFrom-EnvValue $last)
    Raw = $raw
    Plain = $plain
    OtherForm = $otherForm
    ManyLines = $manyLines
    Sure = ($plain -and -not $otherForm)
    Why = $why
    Text = ""
  }
}

# Splits a WABI_TURN_URI the way the server does: TurnEndpoint::parse in
# core/crates/wabi-server/src/config.rs. Reason is "" when the server accepts it,
# or says why not, never with a part of the value: it may hold a password. The
# tests share scripts/tests/fixtures/turn_uris.json with the server's own.
# [System.Net.IPAddress]::TryParse is no judge here: it takes 8.8.8 and zone ids.
function Get-WabiTurnEndpoint {
  param([AllowNull()][string]$Uri)
  $refused = { param($Why) [pscustomobject]@{ Reason = $Why; Scheme = ""; Server = ""; Port = 0 } }
  $space = '[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]'
  $rest = [regex]::Replace([string]$Uri, ('^' + $space + '+|' + $space + '+\z'), '')
  $scheme = "turn"
  $start = [regex]::Match($rest, '^[Tt][Uu][Rr][Nn]([Ss]?):')
  if ($start.Success) {
    if ($start.Groups[1].Length -gt 0) { $scheme = "turns" }
    $rest = $rest.Substring($start.Length)
  }
  if ($rest.StartsWith('//', [System.StringComparison]::Ordinal)) { $rest = $rest.Substring(2) }
  if ($rest.Length -eq 0) { return & $refused "it names no address" }
  if ($rest -cmatch ('[/?#@\\]|' + $space)) { return & $refused "it has a blank or one of / ? # @ \ in it: write only turn:<address>:<port>" }
  $portText = $null
  if ($rest[0] -eq [char]'[') {
    $match = [regex]::Match($rest, '^\[([^\]]*)\](?::(.*))?\z')
    if (-not $match.Success -or -not (Test-WabiIPv6Text $match.Groups[1].Value)) { return & $refused "what stands in [ ] is not an IPv6 address" }
    if ($match.Groups[1].Value -cmatch '^[0:.]+\z' -or $match.Groups[1].Value -cmatch '^[Ff][Ff][0-9A-Fa-f]{2}:') {
      return & $refused "its IPv6 address is not the address of one machine"
    }
    if ($match.Groups[2].Success) { $portText = $match.Groups[2].Value }
    $server = "[$([System.Net.IPAddress]::Parse($match.Groups[1].Value))]"
  } else {
    $colon = $rest.IndexOf(':', [System.StringComparison]::Ordinal)
    $server = $rest
    if ($colon -ge 0) {
      $server = $rest.Substring(0, $colon)
      $portText = $rest.Substring($colon + 1)
    }
    $server = $server.TrimEnd([char]'.')
    if ($server.Length -gt 253 -or $server -cnotmatch '^(?!-)[0-9A-Za-z-]{1,63}(?<!-)(?:\.(?!-)[0-9A-Za-z-]{1,63}(?<!-))*\z') {
      return & $refused "its host is not written as a domain name or an IP address (an IPv6 address goes in [ ])"
    }
    if ($server -cmatch '^[0-9.]+\z') {
      if (-not (Test-WabiIPv4Text $server)) { return & $refused "its IP address is not four numbers from 0 to 255 without leading zeros" }
      if ($server -cmatch '^(?:0\.0\.0\.0|255\.255\.255\.255|2(?:2[4-9]|3[0-9])\..*)\z') { return & $refused "its IP address is not the address of one machine" }
    }
    $server = $server.ToLowerInvariant()
  }
  $port = if ($scheme -ceq "turns") { 5349 } else { 3478 }
  if ($null -ne $portText) {
    $digits = $portText.TrimStart([char]'0')
    if ($portText -cnotmatch '^[0-9]+\z' -or $digits.Length -eq 0 -or $digits.Length -gt 5 -or [int]$digits -gt 65535) {
      return & $refused "its port is not a number from 1 to 65535"
    }
    $port = [int]$digits
  }
  return [pscustomobject]@{ Reason = ""; Scheme = $scheme; Server = $server; Port = $port }
}

# Four numbers from 0 to 255 without leading zeros, as Rust and coturn want them.
function Test-WabiIPv4Text {
  param([string]$Text)
  $byte = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  return $Text -cmatch ('^' + $byte + '(?:\.' + $byte + '){3}\z')
}

# An IPv6 address as Rust's Ipv6Addr reads it: up to eight groups of one to four
# hex digits, at most one "::", perhaps an IPv4 address at the end, no zone id.
function Test-WabiIPv6Text {
  param([string]$Text)
  $halves = @($Text -split '::')
  if ($Text -cnotmatch '^[0-9A-Fa-f:.]+\z' -or $halves.Count -gt 2) { return $false }
  $count = 0
  for ($half = 0; $half -lt $halves.Count; $half++) {
    if ($halves[$half].Length -eq 0) { continue }
    $groups = @($halves[$half] -split ':')
    for ($index = 0; $index -lt $groups.Count; $index++) {
      $atEnd = ($half -eq $halves.Count - 1) -and ($index -eq $groups.Count - 1)
      if ($groups[$index] -cmatch '^[0-9A-Fa-f]{1,4}\z') { $count += 1 }
      elseif ($atEnd -and (Test-WabiIPv4Text $groups[$index])) { $count += 2 }
      else { return $false }
    }
  }
  if ($halves.Count -eq 2) { return $count -le 7 }
  return $count -eq 8
}

# An IPv6 address in hex digits and colons only.
function Test-WabiPlainIPv6 {
  param([string]$Text)
  return (-not $Text.Contains('.')) -and (Test-WabiIPv6Text $Text)
}

# "" when the server accepts this WABI_TURN_URI, or the reason why it does not.
function Test-WabiTurnUri {
  param([AllowNull()][string]$Uri)
  return (Get-WabiTurnEndpoint $Uri).Reason
}

# The address as the server hands it to the app. Only for one it accepts.
function Format-WabiTurnEndpoint {
  param([string]$Uri)
  $endpoint = Get-WabiTurnEndpoint $Uri
  return "$($endpoint.Scheme):$($endpoint.Server):$($endpoint.Port)"
}

# True for a value copied from a public example: .env.example,
# turn-server/README.md and older guides write keys as REPLACE_ME...,
# replace_with... and YOUR_... (in any letter case).
function Test-WabiExampleValue {
  param([AllowNull()][string]$Value)
  if ([string]::IsNullOrEmpty($Value)) { return $false }
  # CultureInvariant: under Turkish settings a capital I is not the capital of i.
  return [regex]::IsMatch($Value, '^(?:replace_me|replace_with|your_)',
    ([System.Text.RegularExpressions.RegexOptions]::IgnoreCase -bor [System.Text.RegularExpressions.RegexOptions]::CultureInvariant))
}

# What the server makes of a sign-in key: validate_jwt_secret in
# core/crates/wabi-server/src/secrets.rs, as a release build runs it. Value is
# what ConvertFrom-EnvValue returned, so one pair of quotes and any comment are
# already gone and are not removed again. The value is trimmed as Rust's
# str::trim does, then refused when it is the known development key or has
# fewer than 32 UTF-8 bytes. Empty: nothing is left after trimming, which the
# server reads as "not set". Example: it is a public example value.
function Test-WabiJwtKey {
  param([AllowNull()][string]$Value)
  $space = '[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+'
  $trimmed = ""
  if ($null -ne $Value) { $trimmed = [regex]::Replace($Value, ('^' + $space + '|' + $space + '\z'), '') }
  $reason = ""
  if ($trimmed.Length -eq 0) {
    $reason = "it is empty"
  } elseif (Test-WabiSameText $trimmed 'dev-secret-change-in-production') {
    $reason = "it is the known development key"
  } elseif ([System.Text.Encoding]::UTF8.GetByteCount($trimmed) -lt 32) {
    $reason = "it is shorter than 32 characters"
  }
  return [pscustomobject]@{
    Accepted = ($reason.Length -eq 0)
    Empty = ($trimmed.Length -eq 0)
    Example = (Test-WabiExampleValue $trimmed)
    Reason = $reason
  }
}

# Why a TURN_HMAC_KEY value cannot be kept: '' (it can), 'empty', 'example' (a
# public example value), 'placeholder' (it starts with '<') or 'refused' (it has
# a character the bundled coturn refuses: a code below 33 or above 126, '#', '\'
# or '"'; turn-server/docker-entrypoint.sh).
function Get-WabiRelayKeyProblem {
  param([AllowNull()][string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value)) { return 'empty' }
  if (Test-WabiExampleValue $Value) { return 'example' }
  if ($Value[0] -eq [char]'<') { return 'placeholder' }
  if ($Value -cmatch '[^\x21-\x7E]|[#\\"]') { return 'refused' }
  return ''
}

# 'yes' when something is at that path (a link counts, as it does for the
# server), 'no' when nothing is, 'unknown' when this user cannot find out.
function Get-WabiPathPresence {
  param([string]$Path)
  try {
    $null = [System.IO.File]::GetAttributes($Path)
    return 'yes'
  } catch {
    $failure = $_.Exception
    while ($null -ne $failure) {
      if ($failure -is [System.IO.FileNotFoundException] -or $failure -is [System.IO.DirectoryNotFoundException]) {
        return 'no'
      }
      $failure = $failure.InnerException
    }
    return 'unknown'
  }
}

# What this script can see of the server's own data in <Root>/data/wabi-server,
# read the way resolve_jwt_secret (core/crates/wabi-server/src/secrets.rs) reads
# it when .env names no sign-in key:
#   'own-key'      jwt_secret is there, and the server uses it
#   'fresh'        no jwt_secret, and wabidb is missing or holds only start-up
#                  coordination files (bootstrap_guard.rs): the server makes a key
#   'data'         no jwt_secret, and wabidb holds anything else: the server
#                  refuses to start
#   'unknown-data' no jwt_secret, and wabidb is there but cannot be listed
#   'unknown-key'  this user cannot find out whether jwt_secret is there
function Get-WabiServerDataState {
  param([string]$Root)
  $serverData = Join-Path (Join-Path $Root "data") "wabi-server"
  $key = Get-WabiPathPresence (Join-Path $serverData "jwt_secret")
  if ($key -eq 'yes') { return 'own-key' }
  if ($key -ne 'no') { return 'unknown-key' }
  $database = Join-Path $serverData "wabidb"
  $there = Get-WabiPathPresence $database
  if ($there -eq 'no') { return 'fresh' }
  if ($there -ne 'yes') { return 'unknown-data' }
  try {
    foreach ($path in [System.IO.Directory]::GetFileSystemEntries($database)) {
      $name = [System.IO.Path]::GetFileName($path)
      $attributes = [System.IO.File]::GetAttributes($path)
      # Only a regular file counts: a folder or a link with such a name is data.
      $regular = (($attributes -band [System.IO.FileAttributes]::Directory) -eq 0) -and
        (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)
      $startUp = ($name -ceq '.lock') -or ($name -ceq '.wabi-secret-publication.lock') -or
        ($name.StartsWith('.wabi-secret-', [System.StringComparison]::Ordinal) -and
          $name.EndsWith('.tmp', [System.StringComparison]::Ordinal))
      if (-not ($regular -and $startUp)) { return 'data' }
    }
  } catch {
    return 'unknown-data'
  }
  return 'fresh'
}

# Decides this run's sign-in key and relay key from the lines of .env. A usable
# key is kept and its line stays as written; a new one is made only when the key
# is missing, a public example or one the server or the bundled relay refuses.
# With $RelayMayBeOwn a relay key only the bundled relay refuses, or one that
# looks like a placeholder, stays: a relay elsewhere may use it.
# Writes nothing, and no message holds a key.
#   TurnSecret  the TURN_HMAC_KEY in force after this run (kept or new)
#   JwtSecret   a new JWT_SECRET, or "" when this run writes none
#   Answers     the keys this run writes: replaced in place, or added
#   Notes       what to tell the operator once the files are written; Kind
#               'first' is a warning that must come before: everyone signs in again
#   TurnKeyLines  what Get-WabiEnvKeyLines says of the TURN_HMAC_KEY lines
#   TurnKeyFault  why the key that stays in force is not one for the relay, as
#                 words that follow "the last one is"; '' when nothing is wrong
# A name on more than one line is never changed or added to; the last line's
# value counts, as for Compose. This throws, before anything is written, only
# when the server itself would refuse to start for want of a sign-in key.
function Get-WabiKeyPlan {
  param([string]$Root, [object[]]$Entries, [bool]$RelayMayBeOwn = $false)

  $answers = [ordered]@{}
  $jwtNew = ''
  $notes = [System.Collections.Generic.List[object]]::new()
  $wabiLines = Get-WabiEnvKeyLines $Entries 'WABI_JWT_KEY'
  $jwtLines = Get-WabiEnvKeyLines $Entries 'JWT_SECRET'
  $relayLines = Get-WabiEnvKeyLines $Entries 'TURN_HMAC_KEY'
  $oldNameLines = Get-WabiEnvKeyLines $Entries 'TURN_SHARED_SECRET'
  $exampleWarning = "in .env is a public example value: anyone who knows it can sign in as any account. This script left it as it is. Replace it with a random value of at least 32 characters; everyone then signs in again."

  # The sign-in key. The server reads WABI_JWT_KEY, else JWT_SECRET, else its own
  # data/wabi-server/jwt_secret. A line that is empty once trimmed counts as not
  # set, as for the server, and stays as written.
  $wabiCheck = Test-WabiJwtKey $wabiLines.Value
  $jwtCheck = Test-WabiJwtKey $jwtLines.Value
  $unsure = $null
  if (-not $wabiLines.Sure) { $unsure = $wabiLines }
  elseif ($wabiCheck.Empty -and -not $jwtLines.Sure) { $unsure = $jwtLines }
  if ($null -ne $unsure) {
    # Never stop, replace or add a key on a reading this script cannot be sure of.
    $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "This script cannot be sure how Compose reads the $($unsure.Name) line in .env: $($unsure.Why). So it did not check the sign-in key and left WABI_JWT_KEY and JWT_SECRET as they are. The server checks the key when it starts." })
  } elseif (-not $wabiCheck.Empty) {
    if (-not $wabiCheck.Accepted) {
      $where = ""
      if ($wabiLines.Count -gt 1) { $where = " It is on $($wabiLines.Count) lines in .env, and the last one counts." }
      throw "WABI_JWT_KEY in .env is not a sign-in key the server accepts ($($wabiCheck.Reason)), and the server will not start.$where Replace it with a random value of at least 32 characters, or delete it, and run this script again."
    }
    if ($wabiCheck.Example) {
      $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "WABI_JWT_KEY $exampleWarning" })
    }
    # The server does not read JWT_SECRET while WABI_JWT_KEY is set: it stays as it is.
  } elseif (-not $jwtCheck.Empty) {
    if ($jwtLines.Count -gt 1) {
      if (-not $jwtCheck.Accepted) {
        throw "JWT_SECRET in .env is not a sign-in key the server accepts ($($jwtCheck.Reason)), and the server will not start. It is on $($jwtLines.Count) lines in .env, and the last one counts. Replace it with a random value of at least 32 characters, or delete it, and run this script again."
      }
      if ($jwtCheck.Example) {
        $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "JWT_SECRET $exampleWarning" })
      }
    } elseif ($jwtCheck.Example) {
      $jwtNew = New-SecretBase64
      $notes.Add([pscustomobject]@{ Kind = 'first'; Text = "JWT_SECRET in .env was a public example value. Made a new one; everyone signs in again." })
    } elseif (-not $jwtCheck.Accepted) {
      $jwtNew = New-SecretBase64
      $notes.Add([pscustomobject]@{ Kind = 'first'; Text = "JWT_SECRET in .env was not one the server accepts ($($jwtCheck.Reason)), so the server could not start with it. Made a new one; everyone signs in again." })
    }
  } else {
    $state = Get-WabiServerDataState $Root
    if ($state -eq 'own-key') {
      $notes.Add([pscustomobject]@{ Kind = 'ok'; Text = "The server keeps its own sign-in key in data/wabi-server/jwt_secret; this script wrote no JWT_SECRET." })
    } elseif ($state -eq 'unknown-key') {
      $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "This script could not look inside data/wabi-server, so it cannot tell whether the server has its own sign-in key there, and it wrote no JWT_SECRET. The server uses its own key if it has one and makes one on a first start. If it reports that jwt_secret is missing, put JWT_SECRET back from a copy of .env." })
    } elseif ($state -eq 'data') {
      $where = ""
      if ($jwtLines.Count -gt 1) { $where = " JWT_SECRET is on $($jwtLines.Count) lines in .env; keep only one of them." }
      throw ("This server has data but no sign-in key in .env or data/wabi-server/jwt_secret, and the server will not start like that. Put JWT_SECRET back from a copy of .env (for example a .env.bak- file). If you have no copy, add JWT_SECRET= followed by a new random value of at least 32 characters by hand; everyone then signs in again.$where This PowerShell line prints such a value: " +
        '$b = New-Object byte[] 48; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)')
    } elseif ($jwtLines.Count -gt 1) {
      $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "This script made no sign-in key, because it does not change a name that is on several lines. Keep one JWT_SECRET line and run this script again; a server without data makes its own key on its first start." })
    } elseif ($state -eq 'fresh') {
      $jwtNew = New-SecretBase64
      $notes.Add([pscustomobject]@{ Kind = 'ok'; Text = "Made a new sign-in key (JWT_SECRET)." })
    } else {
      $jwtNew = New-SecretBase64
      $notes.Add([pscustomobject]@{ Kind = 'first'; Text = "Made a new sign-in key (JWT_SECRET). This script could not look inside data/wabi-server/wabidb: if the server already has accounts, everyone signs in again." })
    }
  }
  if ($jwtNew.Length -gt 0) { $answers['JWT_SECRET'] = $jwtNew }
  foreach ($lines in @($wabiLines, $jwtLines)) {
    if ($lines.Count -gt 1) {
      $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "$($lines.Name) is on $($lines.Count) lines in .env; this script changed none of them." })
    }
  }

  # The relay key coturn and the server share.
  $turnSecret = $relayLines.Value
  $turnKeyFault = ''
  $relayProblem = Get-WabiRelayKeyProblem $relayLines.Value
  if (-not $relayLines.Sure) {
    # As for the sign-in key: never judge or replace a key on a reading that may
    # be wrong. Compose can read such a line as empty, so Write-WabiEnvFiles does
    # not switch the relay on beside it either.
    $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "This script cannot be sure how Compose reads the TURN_HMAC_KEY line in .env: $($relayLines.Why). So it left that line as it is and made no new key. Write the key itself there, as TURN_HMAC_KEY=value; put a key that has a `$ of its own in single quotes." })
    if ($relayLines.Count -gt 1) {
      $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "TURN_HMAC_KEY is on $($relayLines.Count) lines in .env; this script changed none of them." })
    }
  } elseif ($relayLines.Count -gt 1) {
    $hint = ""
    if ($relayProblem -eq 'empty') {
      $turnKeyFault = "empty"
      $hint = " The last one is empty, so the relay has no key; keep one line and run this script again."
    } elseif ($relayProblem -eq 'example') {
      $turnKeyFault = "a public example value"
      $hint = " The last one is a public example value, so anyone could make relay passwords; replace it by hand."
    } elseif ($relayProblem -eq 'placeholder') {
      $turnKeyFault = "a placeholder"
      $hint = " The last one is a placeholder; replace it by hand."
    } elseif ($relayProblem -eq 'refused') {
      $turnKeyFault = "a key with a character the bundled relay refuses"
      $hint = " The last one has a character the bundled relay refuses; replace it by hand."
    }
    $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "TURN_HMAC_KEY is on $($relayLines.Count) lines in .env; this script changed none of them.$hint" })
  } elseif ($RelayMayBeOwn -and $relayProblem -eq 'refused') {
    # The server accepts it, and a relay the operator runs elsewhere may too.
    $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "TURN_HMAC_KEY in .env has a character the bundled relay refuses. This script left it as it is, because you set the relay in .env yourself. If you use the bundled relay, replace the key with a random value of at least 32 letters and digits." })
  } elseif ($RelayMayBeOwn -and $relayProblem -eq 'placeholder') {
    $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "TURN_HMAC_KEY in .env starts with '<', like a placeholder. This script left it as it is, because you set the relay in .env yourself. If it is a placeholder, anyone could guess it: replace it with a random value of at least 32 letters and digits, on your relay too if that runs elsewhere." })
  } elseif ($relayProblem.Length -gt 0) {
    $turnSecret = New-SecretBase64
    $answers['TURN_HMAC_KEY'] = $turnSecret
    if ($relayProblem -eq 'refused') {
      $notes.Add([pscustomobject]@{ Kind = 'warn'; Text = "Made a new TURN_HMAC_KEY: the old one had a character the bundled relay refuses." })
    } elseif ($relayProblem -eq 'example') {
      $notes.Add([pscustomobject]@{ Kind = 'ok'; Text = "Made a new TURN_HMAC_KEY, the key coturn and the server share (the old value was the public example)." })
    } elseif ($relayProblem -eq 'placeholder') {
      $notes.Add([pscustomobject]@{ Kind = 'ok'; Text = "Made a new TURN_HMAC_KEY, the key coturn and the server share (the old value was a placeholder)." })
    } else {
      $notes.Add([pscustomobject]@{ Kind = 'ok'; Text = "Made a new TURN_HMAC_KEY, the key coturn and the server share." })
    }
  }
  if ($oldNameLines.Count -gt 0) {
    $notes.Add([pscustomobject]@{ Kind = 'info'; Text = "TURN_SHARED_SECRET in .env is not read by anything; you may delete that line." })
  }

  return [pscustomobject]@{
    TurnSecret = $turnSecret
    JwtSecret = $jwtNew
    Answers = $answers
    Notes = $notes.ToArray()
    TurnKeyLines = $relayLines
    TurnKeyFault = $turnKeyFault
  }
}

# Where the server answers on this PC. docker-compose.yml publishes one port for
# the whole site: "${WABI_PORT_OUT:-3001}:3000". WABI_PORT_OUT may name an address
# too, as in 192.0.2.10:8081. Known is $false for a line this script cannot read.
function Get-WabiServerAddress {
  param([object[]]$Entries)
  $lines = Get-WabiEnvKeyLines $Entries 'WABI_PORT_OUT'
  $match = [regex]::Match([string]$lines.Value, '^(?:([0-9.]*|\[[0-9A-Fa-f:.]+\]):)?([0-9]+)\z')
  $address = "localhost:3001"
  if ($lines.Sure -and $match.Success) {
    $address = $match.Groups[1].Value
    if ($address -in @('', '0.0.0.0', '127.0.0.1', '[::]', '[::1]')) { $address = "localhost" }
    $address += ":" + $match.Groups[2].Value
  }
  return [pscustomobject]@{
    Address = $address
    Known = $lines.Sure -and ($match.Success -or [string]::IsNullOrWhiteSpace($lines.Value))
  }
}

# The Caddyfile for a domain, or for none. $Proxy holds the lines that send the
# requests on.
function Get-WabiCaddyfileText {
  param([string]$SiteDomain, [string]$Proxy)
  if ($SiteDomain) {
    return @"
$SiteDomain {
$Proxy
}

gateway.$SiteDomain {
    reverse_proxy localhost:8095
}
"@
  }
  return @"
:80 {
$Proxy
}

# Optional gateway host template:
# gateway.example.com {
#     reverse_proxy localhost:8095
# }
"@
}

# What to do with the site address when nobody answered the question about a
# domain: a value that is there stays. What a run without a domain writes itself
# (localhost, and this PC's address as the relay's name) is no such value, unless
# a real address stands beside it.
#   Kept     the names that stay as they are; the others follow this run
#   HasSite  FRONTEND_URL or PUBLIC_URL holds an address of the operator's
#   Url      that address, or "" when this script cannot be sure of it
#   Domain   the domain in it, or ""
function Get-WabiKeptSite {
  param([object[]]$Entries)
  $localhost = '^http://localhost(?::[0-9]+)?'
  $own = @{
    FRONTEND_URL = "$localhost\z"
    PUBLIC_URL = "$localhost\z"
    ALLOWED_ORIGINS = "$localhost,https://tauri\.localhost,tauri://localhost\z"
    TURN_REALM = '^(?:[0-9.]+|[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*)(?:/|\z)'
  }
  $filled = @(@('FRONTEND_URL', 'PUBLIC_URL', 'ALLOWED_ORIGINS', 'TURN_REALM') | ForEach-Object { Get-WabiEnvKeyLines $Entries $_ } |
    Where-Object { -not ($_.Sure -and [string]::IsNullOrWhiteSpace($_.Value)) })
  $given = @($filled | Where-Object { -not ($_.Sure -and $_.Value -cmatch $own[$_.Name]) })
  $sites = @($given | Where-Object { $_.Name -cmatch '_URL\z' })
  $url = [string](@($sites | Where-Object { $_.Sure } | ForEach-Object { $_.Value }) | Select-Object -First 1)
  $domain = ""
  $match = [regex]::Match($url, '^https://([^/:]+)/?\z')
  if ($match.Success) { $domain = [string](Normalize-DomainValue -Value $match.Groups[1].Value) }
  $kept = if ($sites.Count -gt 0) { $filled } else { $given }
  return [pscustomobject]@{
    Kept = @($kept | ForEach-Object { $_.Name }); HasSite = $sites.Count -gt 0; Url = $url; Domain = $domain
  }
}

# A blank $ResolvedPublicIp, and $DomainAnswered $false, mean that nobody answered
# that question: what .env has then stays. Only where it has nothing does this PC
# count as 127.0.0.1, or as one without a domain.
function Write-WabiEnvFiles {
  param(
    [string]$Root,
    [string]$ResolvedDomain,
    [string]$ResolvedPublicIp,
    [bool]$EnableTurn,
    [string]$ResolvedGiphyApiKey,
    [bool]$Podman = $false,
    [bool]$DomainAnswered = $true
  )

  # A full path, so [System.IO.File] calls do not resolve against the process's
  # working directory, which can differ from PowerShell's location.
  $Root = (Resolve-Path -LiteralPath $Root).ProviderPath
  $envPath = Join-Path $Root ".env"
  $frontendEnvPath = Join-Path $Root "frontend/.env"
  $caddyPath = Join-Path $Root "Caddyfile"

  # The lines .env has now; the key rules and the relay rules both read them here.
  $envEntries = @()
  if (Test-Path -LiteralPath $envPath) { $envEntries = @(Read-WabiEnvLines $envPath $Podman) }

  # Relay lines already in .env. A value the operator wrote by hand is never
  # changed: it is carried over as it is. SETUP_WINDOWS_CALL_RELAY_SWITCH and
  # SETUP_WINDOWS_CALL_RELAY_URI record what this script itself wrote, so a later
  # run changes only those values. WABI_TURN_SECRET is never written by this script.
  # A relay name on more than one line counts as written by hand: none of those
  # lines is changed, and the checks below use the last value. So does a line
  # this script cannot read with certainty.
  $relayNames = @('WABI_TURN_ENABLED', 'WABI_TURN_URI', 'WABI_TURN_SECRET',
    'SETUP_WINDOWS_CALL_RELAY_SWITCH', 'SETUP_WINDOWS_CALL_RELAY_URI')
  $relayLines = @{}
  $relayRepeated = @()
  foreach ($name in $relayNames) {
    # Names are case-sensitive, as Compose and the server read them.
    $relayLines[$name] = Get-WabiEnvKeyLines $envEntries $name
    if ($relayLines[$name].Count -gt 1) { $relayRepeated += [pscustomobject]@{ Name = $name; Count = $relayLines[$name].Count } }
  }
  $enabledLines = $relayLines['WABI_TURN_ENABLED']
  $uriLines = $relayLines['WABI_TURN_URI']
  $secretLines = $relayLines['WABI_TURN_SECRET']
  $switchMarkLines = $relayLines['SETUP_WINDOWS_CALL_RELAY_SWITCH']
  $uriMarkLines = $relayLines['SETUP_WINDOWS_CALL_RELAY_URI']
  $switchMarkRepeated = $switchMarkLines.Count -gt 1
  $uriMarkRepeated = $uriMarkLines.Count -gt 1
  $hasEnabled = $enabledLines.Count -gt 0
  $hasUri = $uriLines.Count -gt 0
  $hasSecret = $secretLines.Count -gt 0
  # The server ignores blanks round the word too (inside quotes, say).
  $enabledText = $enabledLines.Value.Trim().ToLowerInvariant()
  $uriText = $uriLines.Value
  $secretText = $secretLines.Value
  # A mark on more than one line, or without '=', is not this script's: what it
  # marks counts as hand-written. A switch mark that is not exactly true or false
  # is no mark. The switch itself is this script's only while its line is, sign for
  # sign, what this script wrote: FALSE, quotes, blanks or a note are the operator's.
  $markSwitch = if ($switchMarkRepeated -or $switchMarkLines.OtherForm) { "" } else { $switchMarkLines.Value }
  if ($markSwitch -cnotmatch '^(?:true|false)\z') { $markSwitch = "" }
  $markUri = if ($uriMarkRepeated -or $uriMarkLines.OtherForm) { "" } else { $uriMarkLines.Value }
  $enabledByHand = $hasEnabled -and ($enabledLines.Count -gt 1 -or $markSwitch.Length -eq 0 -or
    -not (Test-WabiSameText $enabledLines.Raw "WABI_TURN_ENABLED=$markSwitch"))
  $uriByHand = (-not $uriLines.Sure) -or ($hasUri -and ($uriLines.Count -gt 1 -or [string]::IsNullOrEmpty($markUri) -or
    -not [string]::Equals($uriText, $markUri, [System.StringComparison]::OrdinalIgnoreCase)))
  $uriHandText = $uriByHand -and ((-not $uriLines.Sure) -or -not [string]::IsNullOrWhiteSpace($uriText))
  # Why the server refuses the address in .env; "" when it does not, or when this
  # script cannot be sure what the line holds. The server reads the address only
  # while the relay is on. $uriFault is that of an address of the operator; this
  # script's own is written again unless its line stays as it is.
  $uriRefused = if ($uriLines.Sure -and -not [string]::IsNullOrWhiteSpace($uriText)) { Test-WabiTurnUri $uriText } else { "" }
  $uriFault = if ($uriHandText) { $uriRefused } else { "" }
  # True when the operator set the relay's address, also while the relay is off,
  # or when .env has the relay on, or perhaps on, and the operator set its switch:
  # the relay may then run elsewhere, with this key.
  $relayMayBeOwn = $uriHandText -or (-not $enabledLines.Sure) -or (($enabledText -in @('true', '1')) -and ($enabledByHand -or $uriByHand))

  # A usable sign-in key and relay key are kept. $jwtSecret is a new JWT_SECRET
  # or "" when this run writes none; $turnSecret is the TURN_HMAC_KEY in force.
  $keyPlan = Get-WabiKeyPlan -Root $Root -Entries $envEntries -RelayMayBeOwn $relayMayBeOwn
  $jwtSecret = $keyPlan.JwtSecret
  $turnSecret = $keyPlan.TurnSecret

  $externalIpLines = Get-WabiEnvKeyLines $envEntries 'TURN_EXTERNAL_IP'
  $ipAnswered = -not [string]::IsNullOrWhiteSpace($ResolvedPublicIp)
  $ipKept = (-not $ipAnswered) -and
    -not ($externalIpLines.Sure -and [string]::IsNullOrWhiteSpace($externalIpLines.Value))
  $ipUnknown = $ipKept -and -not $externalIpLines.Sure
  if ($ipKept -and -not $ipUnknown) { $ResolvedPublicIp = $externalIpLines.Value }

  $server = Get-WabiServerAddress $envEntries
  $noDomainUrl = "http://$($server.Address)"
  $site = $null
  if (-not $DomainAnswered) {
    $site = Get-WabiKeptSite $envEntries
    $ResolvedDomain = $site.Domain
  }
  $siteKept = $null -ne $site -and $site.HasSite

  $hasDomain = -not [string]::IsNullOrWhiteSpace($ResolvedDomain)
  if ($hasDomain) {
    $baseUrl = "https://$ResolvedDomain"
    $turnRealm = $ResolvedDomain
  } else {
    $baseUrl = if ($siteKept -and $site.Url) { $site.Url } else { $noDomainUrl }
    $turnRealm = if ([string]::IsNullOrWhiteSpace($ResolvedPublicIp)) { "127.0.0.1" } else { $ResolvedPublicIp }
  }

  $allowedOrigins = "$baseUrl,https://tauri.localhost,tauri://localhost"
  $externalIp = if ([string]::IsNullOrWhiteSpace($ResolvedPublicIp)) { "127.0.0.1" } else { $ResolvedPublicIp }
  $turnProfileEnabled = if ($EnableTurn) { "true" } else { "false" }

  # The server's call relay (WABI_TURN_ENABLED) is switched on only when the
  # relay was chosen and the address other devices are given is one they can
  # reach: not loopback, private, carrier-shared (CGNAT), link-local or multicast.
  # TryParse also accepts shorthand such as 8.8.8 or 134744072 and IPv6 zone ids
  # such as %5, which coturn or the server refuse, so the address must also be
  # written the plain way: the parsed address printed back gives the same text, or
  # it is IPv6 in hex digits and colons (capitals and leading zeros are fine there).
  $relayParts = $externalIp -split '/', 2
  $relayHostText = $relayParts[0].Trim()
  $relayAddress = $null
  $relayParsed = [System.Net.IPAddress]::TryParse($relayHostText, [ref]$relayAddress)
  $relayUsable = $false
  $relayPrivate = $false
  $relayIsIPv6 = $false
  $relayNotPlain = $false
  $relayNamed = $relayHostText
  if ($relayParsed) {
    $relayIsIPv6 = $relayAddress.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6
    # ScopeId throws for IPv4 addresses, so it is read only for IPv6.
    $relayPlain = (($relayAddress.ToString() -eq $relayHostText) -or (Test-WabiPlainIPv6 $relayHostText)) -and
      ((-not $relayIsIPv6) -or ($relayAddress.ScopeId -eq 0))
    if ($relayPlain -and $relayParts.Count -gt 1) {
      # TURN_EXTERNAL_IP may be "public/private"; coturn checks the second part too.
      $relayInnerText = $relayParts[1].Trim()
      $relayInner = $null
      $relayPlain = [System.Net.IPAddress]::TryParse($relayInnerText, [ref]$relayInner) -and
        (($relayInner.ToString() -eq $relayInnerText) -or (Test-WabiPlainIPv6 $relayInnerText)) -and
        (($relayInner.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetworkV6) -or ($relayInner.ScopeId -eq 0))
      # The next steps name the part that is wrong.
      if (-not $relayPlain) { $relayNamed = if ($relayInnerText) { $relayInnerText } else { "The part after '/'" } }
    }
    $relayNotPlain = -not $relayPlain
  }
  if ($relayParsed -and -not $relayNotPlain) {
    $relayReserved = [System.Net.IPAddress]::IsLoopback($relayAddress) -or
      $relayAddress.Equals([System.Net.IPAddress]::Any) -or
      $relayAddress.Equals([System.Net.IPAddress]::IPv6Any) -or
      $relayAddress.Equals([System.Net.IPAddress]::None) -or
      $relayAddress.Equals([System.Net.IPAddress]::Broadcast)
    $b = $relayAddress.GetAddressBytes()
    if ($relayIsIPv6) {
      $relayInternal = $relayAddress.IsIPv6LinkLocal -or $relayAddress.IsIPv6SiteLocal -or
        (($b[0] -band 0xfe) -eq 0xfc)
      # ::/8 holds no address a device on the internet has: ::5, ::203.0.113.5.
      $relayReserved = $relayReserved -or ($b[0] -eq 0) -or $relayAddress.IsIPv6Multicast -or $relayAddress.IsIPv4MappedToIPv6
    } else {
      $relayInternal = ($b[0] -eq 10) -or
        ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or
        ($b[0] -eq 192 -and $b[1] -eq 168) -or
        ($b[0] -eq 100 -and $b[1] -ge 64 -and $b[1] -le 127) -or
        ($b[0] -eq 169 -and $b[1] -eq 254)
      $relayReserved = $relayReserved -or ($b[0] -eq 0) -or ($b[0] -eq 127) -or ($b[0] -ge 224)
    }
    $relayUsable = -not ($relayReserved -or $relayInternal)
    $relayPrivate = $relayInternal -and -not $relayReserved
  }
  $serverRelayOn = $EnableTurn -and $relayUsable
  $generatedTurnUri = ""
  if ($serverRelayOn) {
    $generatedTurnUri = if ($relayIsIPv6) { "turn:[$($relayAddress.ToString())]:3478" } else { "turn:${relayHostText}:3478" }
  }

  # The lines that decide the relay and that this script cannot read with
  # certainty. On such a line it never switches the relay on or off and changes
  # no relay line: it names the line and leaves the decision to the server.
  $relayUnsure = @()
  foreach ($lines in @($enabledLines, $uriLines, $secretLines, $keyPlan.TurnKeyLines)) {
    if (-not $lines.Sure) { $relayUnsure += $lines }
  }
  # Any other TURN_EXTERNAL_IP line is replaced by this run's plain address.
  if ($ipUnknown -or $externalIpLines.OtherForm -or $externalIpLines.ManyLines) { $relayUnsure += $externalIpLines }
  # Two settings only coturn reads, on lines that stay as written: with a value it
  # would not start with, or another address, the relay is not switched on either.
  elseif ($relayUsable -and $externalIpLines.Count -gt 1 -and
    -not (Test-WabiSameText (($externalIpLines.Value -split '/', 2)[0].Trim()) $relayHostText)) {
    $relayUnsure += [pscustomobject]@{ Name = 'TURN_EXTERNAL_IP'; Why = ""
      Text = "TURN_EXTERNAL_IP is on $($externalIpLines.Count) lines in .env. The last one, which coturn uses, does not have the address of this run ($relayHostText). Keep one TURN_EXTERNAL_IP line and run this script again." }
  }
  $realmLines = Get-WabiEnvKeyLines $envEntries 'TURN_REALM'
  $realmStays = $realmLines.Count -gt 1 -or $realmLines.ManyLines -or ($null -ne $site -and $site.Kept -ccontains 'TURN_REALM')
  if ($relayUsable -and $realmStays -and (-not $realmLines.OtherForm) -and $realmLines.Value -cmatch '[^\x21-\x7E]|[#\\"]') {
    $relayUnsure += [pscustomobject]@{ Name = 'TURN_REALM'; Why = ""
      Text = "TURN_REALM in .env has a blank or another character coturn refuses, so coturn does not start. Write your domain or public IP there, on one line, and run this script again." }
  }

  # Nobody gave an address and .env has none this script would use: a relay that
  # is on, with an address of its own, stays on.
  $relayLeft = (-not $ipAnswered) -and (-not $relayUsable) -and $hasEnabled -and ($enabledText -in @('true', '1')) -and
    -not [string]::IsNullOrWhiteSpace($uriText)

  # Values the server refuses to start with stop the script before anything is written.
  if ($hasEnabled -and $enabledLines.Sure -and $enabledText -cnotmatch '^(?:true|false|1|0)\z') {
    # Never show the value: a line that ran into the next one may hold a key.
    $what = if ($enabledText.Length -eq 0) { "is empty" } else { "has a value the server does not accept" }
    $hint = ""
    if ($enabledText -cmatch '[^\x20-\x7E\t]') { $hint = " It holds a character that may not show here, so type the value again." }
    elseif ($enabledText -cmatch '[\s=#]') { $hint = " It holds more than one word: give each setting a line of its own, and put a space, not a tab, before a # comment." }
    throw "WABI_TURN_ENABLED in .env $what. The server refuses to start unless it is true or false.$hint Fix or delete that line and run this script again."
  }

  # Relay values this run sets ($relayAnswers, in the order a new file has them)
  # and the script's own relay lines it leaves out ($relayDrop). Every other
  # relay line, and every line of a name on more than one line, stays as written.
  $relayAnswers = [ordered]@{}
  $relayDrop = @()
  $relayKept = @()
  if ($hasSecret -or $secretLines.OtherForm) { $relayKept += 'WABI_TURN_SECRET' }
  $relayReason = ""

  if ((-not $enabledLines.Sure) -or ($EnableTurn -and (-not $enabledByHand) -and (-not $uriFault) -and ($relayLeft -or $relayUnsure.Count -gt 0))) {
    # Change no relay line. A relay this script switched on earlier stays on, and
    # one that is off stays off. Not for -DisableTurn with a switch it can read:
    # that is the operator's own answer, and switching off needs no other line.
    $relayReason = "unsure"
    $relayOn = $enabledLines.Sure -and $hasEnabled -and ($enabledText -in @('true', '1'))
    $turnUri = ""
    if ($uriByHand) { $relayKept = @('WABI_TURN_URI') + $relayKept }
    if (-not $enabledLines.Sure) { $relayKept = @('WABI_TURN_ENABLED') + $relayKept }
  } elseif ($enabledByHand) {
    # The operator's switch, URI and secret stay exactly as written.
    $handLines = @('WABI_TURN_ENABLED')
    if ($uriByHand) { $handLines += 'WABI_TURN_URI' }
    $relayKept = $handLines + $relayKept
    $relayOn = $enabledText -in @('true', '1')
    $turnUri = if ($hasUri -and $uriLines.Sure) { $uriText } else { "" }
    # The URI mark stays while it still names the URI in .env.
    if (-not ($hasUri -and -not $uriByHand)) { $relayDrop += 'SETUP_WINDOWS_CALL_RELAY_URI' }
    $relayReason = if ($relayOn) { "hand-on" } else { "hand-off" }
  } else {
    # This script owns the switch. A relay it switched on, at an address the
    # operator then put there, may run elsewhere: this PC's own address does not
    # decide about it.
    $relayElsewhere = $EnableTurn -and $uriHandText -and $hasEnabled -and $markSwitch -ceq 'true'
    $relayOn = $serverRelayOn -or $relayElsewhere
    # Beside an address of the operator the relay may run on another machine, with a
    # secret of its own: that one is only pointed out, never judged.
    if ($EnableTurn -and $uriFault) {
      # The server refuses to start with this address and the relay on.
      $relayOn = $false
      $relayReason = "uri-refused"
    } elseif ($relayOn -and $hasSecret -and [string]::IsNullOrWhiteSpace($secretText)) {
      $relayOn = $false
      $relayReason = "secret-empty"
    } elseif ($relayOn -and $hasSecret -and (-not $uriHandText) -and -not (Test-WabiSameText $secretText $turnSecret)) {
      # Compared exactly, letter case included, with the TURN_HMAC_KEY in force.
      $relayOn = $false
      $relayReason = "secret-differs"
    } elseif ($relayOn -and (-not $hasSecret) -and [string]::IsNullOrWhiteSpace($turnSecret)) {
      # Only when TURN_HMAC_KEY is on several lines and the last is empty: this
      # script changes none of them, and the server refuses to start with the
      # relay on and no relay key.
      $relayOn = $false
      $relayReason = "key-empty"
    } elseif ($relayOn -and $keyPlan.TurnKeyFault.Length -gt 0 -and -not ($hasEnabled -and $markSwitch -eq 'true')) {
      # Any other fault of a TURN_HMAC_KEY on several lines. A relay this script
      # switched on earlier stays on: calls may work with a public example key.
      $relayOn = $false
      $relayReason = "key-fault"
    } elseif ($relayOn -and $uriByHand -and (($markSwitch -ne 'true') -or [string]::IsNullOrWhiteSpace($uriText))) {
      $relayOn = $false
      $relayReason = "uri-by-hand"
    } elseif ($relayOn -and $uriByHand) {
      $relayReason = "own-switch-hand-uri"
    }
    $relayEnabledValue = if ($relayOn) { "true" } else { "false" }
    $relayAnswers['WABI_TURN_ENABLED'] = $relayEnabledValue
    if ($uriByHand) {
      $relayKept = @('WABI_TURN_URI') + $relayKept
      $turnUri = $uriText
    } elseif ($relayOn) {
      $turnUri = $generatedTurnUri
      $relayAnswers['WABI_TURN_URI'] = $turnUri
    } else {
      # No WABI_TURN_URI line when the relay is off; the server does not read it then.
      $turnUri = ""
      $relayDrop += 'WABI_TURN_URI'
    }
    if (-not $switchMarkRepeated) { $relayAnswers['SETUP_WINDOWS_CALL_RELAY_SWITCH'] = $relayEnabledValue }
    if ((-not $uriByHand) -and $relayOn) {
      if (-not $uriMarkRepeated) { $relayAnswers['SETUP_WINDOWS_CALL_RELAY_URI'] = $turnUri }
    } else {
      $relayDrop += 'SETUP_WINDOWS_CALL_RELAY_URI'
    }
  }
  # A switch that is on and stays as written, beside a line that certainly holds
  # nothing, or an address the server refuses: that server would not start, so stop
  # before anything is written.
  if ($relayOn -and ($relayReason -eq "hand-on" -or $relayReason -eq "unsure")) {
    if ($uriLines.Sure -and [string]::IsNullOrWhiteSpace($uriText)) {
      throw "WABI_TURN_ENABLED is true in .env but WABI_TURN_URI is empty or missing, and the server refuses to start like that. Set WABI_TURN_URI (for example turn:<public IP>:3478) or set WABI_TURN_ENABLED=false, and run this script again."
    }
    if ($uriRefused) {
      throw "WABI_TURN_URI in .env is not one the server accepts ($uriRefused), and the server will not start with WABI_TURN_ENABLED on. Fix WABI_TURN_URI or set WABI_TURN_ENABLED=false, and run this script again."
    }
    if ($hasSecret -and $secretLines.Sure -and [string]::IsNullOrWhiteSpace($secretText)) {
      throw "WABI_TURN_ENABLED is true in .env but WABI_TURN_SECRET is empty, and the server refuses to start like that. Delete the WABI_TURN_SECRET line (TURN_HMAC_KEY is used instead) or set WABI_TURN_ENABLED=false, and run this script again."
    }
    if ((-not $hasSecret) -and $secretLines.Sure -and $keyPlan.TurnKeyLines.Sure -and [string]::IsNullOrWhiteSpace($turnSecret)) {
      throw "WABI_TURN_ENABLED is true in .env but TURN_HMAC_KEY is on $($keyPlan.TurnKeyLines.Count) lines and the last one, which counts, is empty. The server refuses to start like that. Keep one TURN_HMAC_KEY line (this script fills an empty one) or set WABI_TURN_ENABLED=false, and run this script again."
    }
  }
  # The address in the next steps, as the server hands it out, and only when the
  # server accepts it and it starts with turn: or turns:. The server also takes a
  # bare name, and a key pasted into the wrong line can look like one.
  $shownUri = $turnUri
  if ($turnUri) {
    $shownUri = "the address in WABI_TURN_URI"
    if ($turnUri -cmatch '^\s*[Tt][Uu][Rr][Nn][Ss]?:' -and -not (Test-WabiTurnUri $turnUri)) { $shownUri = Format-WabiTurnEndpoint $turnUri }
  }
  # The server signs with WABI_TURN_SECRET when it is set; coturn checks TURN_HMAC_KEY.
  $relaySecretDiffers = ($relayOn -or $relayReason -eq "uri-by-hand") -and $hasSecret -and $secretLines.Sure -and $keyPlan.TurnKeyLines.Sure -and -not (Test-WabiSameText $secretText $turnSecret)

  # The bundled coturn is started when it was chosen and the address is one it can
  # use. It is also started when a relay that is on may be this PC's own: at the
  # address given now, at a name (which may be this PC's), or while this script
  # changed nothing. Leaving it out would end calls that work today.
  $relayHere = $relayOn -and ((-not $uriHandText) -or
    ((-not $uriFault) -and $uriLines.Sure -and
      ((Get-WabiTurnEndpoint $uriText).Server -cmatch '^[^\[].*[a-z]' -or
        ($relayParsed -and (Get-WabiTurnEndpoint $uriText).Server.Trim([char[]]'[]') -eq $relayAddress.ToString()))))
  $relayStart = $EnableTurn -and ($relayUsable -or $relayHere -or $relayReason -eq "unsure")

  $envContent = @"
FRONTEND_URL=$baseUrl
PUBLIC_URL=$baseUrl
ALLOWED_ORIGINS=$allowedOrigins
NODE_ENV=production
PORT=8080

# Generated by scripts/setup-forWindows.ps1
WABI_MODE=authority
WABI_RUNTIME=rust
STATE_OUTBOX_PATH=
STATE_OUTBOX_REDACT_SENSITIVE=true
STATE_OUTBOX_MAX_BYTES=67108864
STATE_OUTBOX_TRUNCATE_MIN_BYTES=16777216
STATE_PLANE_SCHEMA_VERSION=1
STATE_PLANE_SCHEMA_AUTO_APPLY=true
STATE_REDUCER_INGRESS_ENABLED=false
STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE=true
STATE_REDUCER_INGRESS_MAX_SKEW_MS=300000
STATE_REDUCER_INGRESS_MAX_BODY_BYTES=1048576
WEBHOOK_MAX_BODY_BYTES=65536
WEBHOOK_ALLOW_PRIVATE_TARGETS=false
WEBHOOK_ALLOWED_HOSTS=
WEBHOOK_MAX_DNS_RECORDS=16
WEBHOOK_MAX_CONCURRENT_DELIVERIES=20
WEBHOOK_MAX_EVENT_FANOUT=250

JWT_SECRET=$jwtSecret

DATA_DIR=/app/data
PLUGINS_DIR=/app/plugins
PLUGINS_ENABLED=false
PLUGINS_ALLOW_INSTALL=false
WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED=false
STATIC_DIR=/app/frontend/build

TURN_EXTERNAL_IP=$externalIp
TURN_REALM=$turnRealm
TURN_HMAC_KEY=$turnSecret

MEDIA_LOCAL_ENHANCED_ENABLED=true
MEDIA_SRT_GATEWAY_ENABLED=false
MEDIA_SRT_GATEWAY_URL=
MEDIA_GATEWAY_HEARTBEAT_TIMEOUT_MS=45000
MEDIA_GATEWAY_KEY=
MEDIA_SRT_SESSION_TTL_SECONDS=900
MEDIA_SRT_BASE_PORT=7000
MEDIA_GATEWAY_ORIGIN_URL=http://backend:8080
MEDIA_GATEWAY_REGION=local
MEDIA_GATEWAY_HEARTBEAT_INTERVAL_MS=15000
MEDIA_GATEWAY_SESSION_SYNC_INTERVAL_MS=10000
SFU_PROVIDER=none
LIVEKIT_URL=
LIVEKIT_API_KEY=
LIVEKIT_API_SECRET=
CLOUDFLARE_TUNNEL_TOKEN=
TUNNEL_CONNECTOR=named

OPENMOJI_VERSION=15.1.0
ENABLE_TURN_PROFILE=$turnProfileEnabled
VITE_ENABLE_GOOGLE_STUN=false
VITE_SOCKET_URL=
VITE_GIPHY_API_KEY=$ResolvedGiphyApiKey
"@

  $frontendEnvContent = @"
VITE_SOCKET_URL=
VITE_GIPHY_API_KEY=$ResolvedGiphyApiKey
VITE_ENABLE_GOOGLE_STUN=false
VITE_VIDEO_COMPRESSION_CLIENT_METRICS=false
"@

  $caddyContent = Get-WabiCaddyfileText -SiteDomain $ResolvedDomain -Proxy "    reverse_proxy $($server.Address)"
  # What earlier versions of this script wrote: two ports nothing listens on.
  $oldCaddyContent = Get-WabiCaddyfileText -SiteDomain $ResolvedDomain -Proxy @"
    @backend {
        path /socket.io/* /api/* /uploads/* /health /health/*
    }
    reverse_proxy @backend localhost:8080
    reverse_proxy localhost:3000
"@

  # .env: values that follow this run's answers change; every other key of the
  # template is added only when missing; every other line stays as written.
  $envAnswerNames = @('FRONTEND_URL', 'PUBLIC_URL', 'ALLOWED_ORIGINS', 'TURN_EXTERNAL_IP', 'TURN_REALM',
    'ENABLE_TURN_PROFILE')
  # No answer to a question: its values are added only when missing, like a default.
  $unanswered = @()
  if ($null -ne $site) { $unanswered += $site.Kept }
  if ($ipKept) { $unanswered += 'TURN_EXTERNAL_IP' }
  if ($ipUnknown -and -not $hasDomain) { $unanswered += 'TURN_REALM' }
  $envAnswerNames = @($envAnswerNames | Where-Object { $unanswered -cnotcontains $_ })
  # Never added as a default: a sign-in or relay key is written only when
  # Get-WabiKeyPlan made a new one ($keyPlan.Answers), and is left alone otherwise.
  $neverDefault = @('JWT_SECRET', 'WABI_JWT_KEY', 'TURN_HMAC_KEY')
  # Names whose lines are always removed. Earlier versions of this script wrote the
  # relay's address there, and every VITE_ value of frontend/.env is compiled into
  # app files that anyone can download. The app asks the server for the address
  # after sign-in. Nothing reads these names in .env.
  $envRetired = @('VITE_TURN_SERVER', 'VITE_TURN_PORT', 'VITE_USE_TURNS')
  # No version of this script wrote a relay user name or password for the app, so
  # where there is one, somebody set up a relay in the app on purpose. None wrote a
  # name as the address either: that is a STUN server somebody chose.
  $frontendRetired = $envRetired
  $appRelay = $false
  if (Test-Path -LiteralPath $frontendEnvPath -PathType Leaf) {
    foreach ($name in @('VITE_TURN_USERNAME', 'VITE_TURN_PASSWORD')) {
      $lines = Get-WabiEnvKeyLines @(Read-WabiEnvLines $frontendEnvPath) $name
      if ($lines.OtherForm -or -not [string]::IsNullOrWhiteSpace($lines.Value)) { $appRelay = $true }
    }
    $lines = Get-WabiEnvKeyLines @(Read-WabiEnvLines $frontendEnvPath) 'VITE_TURN_SERVER'
    if ($lines.Value -cmatch '[^0-9A-Fa-f:./]') { $appRelay = $true }
  }
  if ($appRelay) { $frontendRetired = @() }
  $envLayout = [System.Collections.Generic.List[object]]::new()
  foreach ($entry in @(ConvertFrom-WabiEnvTemplate $envContent)) {
    $envLayout.Add($entry)
    if ($entry.Name -ceq 'TURN_HMAC_KEY') {
      foreach ($name in @($relayAnswers.Keys)) {
        $envLayout.Add([pscustomobject]@{ Name = $name; Value = $relayAnswers[$name]; Text = "$name=$($relayAnswers[$name])" })
      }
    }
  }
  $envAnswers = [ordered]@{}
  $envDefaults = [ordered]@{}
  foreach ($entry in $envLayout) {
    if ($null -eq $entry.Name) { continue }
    if ($envAnswerNames -ccontains $entry.Name) { $envAnswers[$entry.Name] = $entry.Value }
    elseif ($relayAnswers.Contains($entry.Name)) { $envAnswers[$entry.Name] = $relayAnswers[$entry.Name] }
    elseif ($keyPlan.Answers.Contains($entry.Name)) { $envAnswers[$entry.Name] = $keyPlan.Answers[$entry.Name] }
    elseif ($neverDefault -cnotcontains $entry.Name) { $envDefaults[$entry.Name] = $entry.Value }
  }

  # frontend/.env: an empty Giphy answer keeps the key already there.
  $frontendAnswerNames = @()
  if (-not [string]::IsNullOrEmpty($ResolvedGiphyApiKey)) { $frontendAnswerNames += 'VITE_GIPHY_API_KEY' }
  $frontendLayout = @(ConvertFrom-WabiEnvTemplate $frontendEnvContent)
  $frontendAnswers = [ordered]@{}
  $frontendDefaults = [ordered]@{}
  foreach ($entry in $frontendLayout) {
    if ($null -eq $entry.Name) { continue }
    if ($frontendAnswerNames -ccontains $entry.Name) { $frontendAnswers[$entry.Name] = $entry.Value }
    else { $frontendDefaults[$entry.Name] = $entry.Value }
  }

  # Every new text first, then every copy, then the writes: .env last, because it
  # holds the keys.
  $envPlan = Get-WabiEnvKeysPlan -Path $envPath -Label ".env" -Layout $envLayout.ToArray() `
    -Answers $envAnswers -Defaults $envDefaults -Drop $relayDrop -Retired $envRetired
  $frontendPlan = Get-WabiEnvKeysPlan -Path $frontendEnvPath -Label "frontend/.env" -Layout $frontendLayout `
    -Answers $frontendAnswers -Defaults $frontendDefaults -Retired $frontendRetired
  $caddyPlan = Get-WabiWholeFilePlan -Path $caddyPath -Label "Caddyfile" -Text $caddyContent
  $caddyKept = $null -ne $site -and $caddyPlan.Exists -and $caddyPlan.Differs -and
    -not (Test-WabiSameLines ([System.IO.File]::ReadAllLines($caddyPath)) @($oldCaddyContent -split "`r?`n"))
  if ($caddyKept) { $caddyPlan.Differs = $false }

  Save-WabiPlannedFiles -Plans @($frontendPlan, $caddyPlan, $envPlan) -BeforeWrite {
    New-Item -ItemType Directory -Force -Path (Join-Path $Root "data") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $Root "uploads") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $Root "plugins") | Out-Null
    foreach ($note in @($keyPlan.Notes)) { if ($note.Kind -eq 'first') { Write-Warn $note.Text } }
  }

  $shownValues = @('FRONTEND_URL', 'PUBLIC_URL', 'ALLOWED_ORIGINS', 'TURN_EXTERNAL_IP', 'TURN_REALM', 'ENABLE_TURN_PROFILE')
  Write-WabiPlanReport -Plan $envPlan -HoldsSecrets $true -ShowValues $shownValues
  Write-WabiPlanReport -Plan $frontendPlan -HoldsSecrets $true
  Write-WabiPlanReport -Plan $caddyPlan -HoldsSecrets $false
  $kept = @()
  if ($null -ne $site) { $kept += $site.Kept }
  if ($caddyKept) { $kept += "the Caddyfile" }
  if ($kept.Count -gt 0) {
    Write-Host "  No domain was given, so this script left these as they are: $($kept -join ', '). To change them, run it again with -Domain <your domain>, or with -Domain no for $noDomainUrl."
  }
  if (-not $server.Known -and -not ($siteKept -and $caddyKept)) {
    Write-Warn "This script cannot tell which port WABI_PORT_OUT in .env gives the server, so it used 3001. Write the port itself there (for example WABI_PORT_OUT=8081) and run this script again."
  }
  if ($ipKept -and -not (Test-WabiSameText $ResolvedPublicIp '127.0.0.1')) {
    $stays = if ($ipUnknown) { "stays as it is" } else { "stays $(Get-WabiShownText $ResolvedPublicIp 'as it is')" }
    Write-Host "  No public address was given or found, so TURN_EXTERNAL_IP in .env $stays. To change it, run this script again with -PublicIp <your public IP>."
  }
  if ($appRelay) {
    Write-Warn "frontend/.env has a relay or STUN server you set for the app (a name in VITE_TURN_SERVER, or VITE_TURN_USERNAME or VITE_TURN_PASSWORD), so this script left the VITE_TURN lines in frontend/.env as they are. Anyone who downloads an app built from this folder can read them."
  }
  # What happened to the sign-in key and the relay key. Never a value.
  foreach ($note in @($keyPlan.Notes)) {
    if ($note.Kind -eq 'warn') { Write-Warn $note.Text }
    elseif ($note.Kind -eq 'ok') { Write-Ok $note.Text }
    elseif ($note.Kind -ne 'first') { Write-Host "  $($note.Text)" }
  }

  # Google STUN stays as frontend/.env has it; the next steps say when it is on.
  $googleStun = @(Read-WabiEnvLines -Path $frontendEnvPath -Podman $Podman | Where-Object { $_.Name -ceq 'VITE_ENABLE_GOOGLE_STUN' })
  $googleStunOn = $googleStun.Count -gt 0 -and (ConvertFrom-EnvValue $googleStun[-1].Value) -ceq 'true'

  $siteUnread = "the address in FRONTEND_URL in .env"
  return @{
    BaseUrl = $(if (-not $siteKept) { $baseUrl } elseif ($site.Url) { Get-WabiShownText $site.Url $siteUnread } else { $siteUnread })
    TurnEnabled = $EnableTurn
    HasDomain = $hasDomain
    GoogleStunOn = $googleStunOn
    RelayOn = $relayOn
    RelayUri = $shownUri
    RelayReason = $relayReason
    RelayKept = $relayKept
    RelaySecretDiffers = $relaySecretDiffers
    RelayUriByHand = $uriHandText
    RelayUriFault = $uriFault
    RelayStart = $relayStart
    # This run turned this script's own "false" into "true".
    RelaySwitchedOn = $relayOn -and $hasEnabled -and (-not $enabledByHand) -and $enabledText -ceq 'false'
    RelayNotPlain = $relayNotPlain
    RelayPrivate = $relayPrivate
    RelayAddress = (Get-WabiShownText $relayNamed "TURN_EXTERNAL_IP in .env")
    RelayRepeated = $relayRepeated
    RelayKeyFault = $keyPlan.TurnKeyFault
    # A new key beside a relay the operator set: another machine may need it too.
    RelayNewKey = $relayMayBeOwn -and $keyPlan.Answers.Contains('TURN_HMAC_KEY')
    RelayUnsure = @($relayUnsure | ForEach-Object { [pscustomobject]@{ Name = $_.Name; Why = $_.Why; Text = $_.Text } })
    # The script's own address, left behind by a run that changed no relay line.
    RelayOldUri = $(if (($relayReason -eq "unsure" -or ($relayReason -eq "hand-on" -and $generatedTurnUri)) -and $relayOn -and (-not $uriByHand) -and
      -not (Test-WabiSameText $uriText $generatedTurnUri)) { if ($uriRefused) { "one the server does not accept" } else { Format-WabiTurnEndpoint $uriText } } else { "" })
    RelaySwitch = $(if (-not $enabledLines.Sure) { "" } elseif (-not $hasEnabled) { "not set" } elseif ($relayOn) { "on" } else { "off" })
  }
}

# The closing "Next steps" lines, one [pscustomobject]@{ Text; Color } per
# line (Color is $null for a plain line). The top level prints them.
function Get-WabiNextSteps {
  param(
    $Result,
    [string]$ComposeDisplay
  )

  $lines = [System.Collections.Generic.List[object]]::new()
  $lines.Add([pscustomobject]@{ Text = ""; Color = $null })
  $lines.Add([pscustomobject]@{ Text = "  Next steps"; Color = 'Cyan' })
  $lines.Add([pscustomobject]@{ Text = ""; Color = $null })
  if ($Result.HasDomain) {
    $lines.Add([pscustomobject]@{ Text = "  1. If you are using a reverse proxy, load the generated Caddyfile (or adapt it to your proxy)."; Color = 'White' })
  } else {
    $lines.Add([pscustomobject]@{ Text = "  1. Start the stack directly with $ComposeDisplay."; Color = 'White' })
  }

  if ($Result.RelayStart) {
    $lines.Add([pscustomobject]@{ Text = "     $ComposeDisplay --profile turn up -d --build"; Color = 'Gray' })
  } else {
    $lines.Add([pscustomobject]@{ Text = "     $ComposeDisplay up -d --build"; Color = 'Gray' })
  }

  $lines.Add([pscustomobject]@{ Text = ""; Color = $null })
  if ($Result.RelayReason -eq "unsure") {
    $switch = if ($Result.RelaySwitch) { " WABI_TURN_ENABLED is $($Result.RelaySwitch)." } else { "" }
    $other = if ($Result.RelayNewKey) { "other " } else { "" }
    $lines.Add([pscustomobject]@{ Text = "  Call relay: this script changed no ${other}relay line in .env.$switch The server checks these lines when it starts."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "hand-on") {
    $at = if ($Result.RelayUri) { " at $($Result.RelayUri)" } else { "" }
    $other = if ($Result.RelayNewKey) { "other " } else { "" }
    $lines.Add([pscustomobject]@{ Text = "  Call relay: on$at. WABI_TURN_ENABLED in .env is on (set by you); this script left the ${other}relay lines as they were."; Color = 'White' })
  } elseif ($Result.RelayReason -eq "own-switch-hand-uri") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: on at $($Result.RelayUri). WABI_TURN_URI in .env is set by you; this script left it as it was. If that address is this PC, open UDP and TCP port 3478 and UDP ports 49160-49200 to it; a Cloudflare tunnel does not carry these ports."; Color = 'White' })
  } elseif ($Result.RelayReason -eq "hand-off") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_ENABLED in .env is off (set by you); this script left it as it was."; Color = 'White' })
  } elseif ($Result.RelayReason -eq "uri-refused") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_URI in .env (set by you) is not one the server accepts ($($Result.RelayUriFault)). Fix it, then set WABI_TURN_ENABLED=true in .env yourself; later runs keep a value you set."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "secret-empty") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_SECRET in .env (set by you) is empty, and the server treats that as no secret. Delete that line (TURN_HMAC_KEY is used instead) and run this script again."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "secret-differs") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_SECRET in .env (set by you) differs from TURN_HMAC_KEY, so the bundled relay would refuse the server's relay passwords. Delete WABI_TURN_SECRET and run this script again."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "key-empty") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. TURN_HMAC_KEY is on more than one line in .env and the last one is empty, so the server would have no relay key and would refuse to start with the relay on. Keep one TURN_HMAC_KEY line (this script fills an empty one) and run this script again."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "key-fault") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. TURN_HMAC_KEY is on more than one line in .env and the last one, which counts, is $($Result.RelayKeyFault). Keep one TURN_HMAC_KEY line, or make the last one a random value of at least 32 letters and digits, and run this script again."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "uri-by-hand") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_URI in .env is set by you but WABI_TURN_ENABLED is not. If that address is right, set WABI_TURN_ENABLED=true in .env yourself; later runs of this script keep it."; Color = 'Yellow' })
  } elseif ($Result.RelayOn) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: on at $($Result.RelayUri). Open UDP and TCP port 3478 and UDP ports 49160-49200 to this PC. A Cloudflare tunnel does not carry these ports. If calls get slower, set WABI_TURN_ENABLED=false in .env; later runs of this script keep a value you set by hand."; Color = 'White' })
  } elseif ($Result.TurnEnabled -and $Result.RelayNotPlain) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. $($Result.RelayAddress) is not written as a plain IP address, and the relay or the server would refuse it. Run this script again with -PublicIp <your public IP>, written the usual way (for example 203.0.113.5), also behind a '/'."; Color = 'Yellow' })
  } elseif ($Result.TurnEnabled -and $Result.RelayPrivate) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. $($Result.RelayAddress) is a private address, so only devices on this network could reach the relay. Run this script again with -PublicIp <your public IP>."; Color = 'Yellow' })
  } elseif ($Result.TurnEnabled) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. $($Result.RelayAddress) is not an address other devices can reach. Run this script again with -PublicIp <your public IP>."; Color = 'Yellow' })
  } else {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. You chose not to run one. 1:1 calls between different networks fall back to this server after a few seconds; direct-only calls, direct DMs and direct file sends between different home networks may not connect."; Color = 'White' })
  }
  if ($Result.RelaySwitchedOn) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: switched on (an earlier run of this script had turned it off). To keep it off, run with -DisableTurn, or delete the SETUP_WINDOWS_CALL_RELAY_SWITCH line from .env so later runs treat WABI_TURN_ENABLED as yours."; Color = 'Yellow' })
  }
  if ($Result.RelayReason -eq "hand-on" -and -not $Result.RelayStart) {
    if ($Result.TurnEnabled) {
      $lines.Add([pscustomobject]@{ Text = "  WABI_TURN_ENABLED is on in .env (set by you), but the address you gave is one the bundled relay cannot use, so the command above does not start it. If WABI_TURN_URI points at this machine, run again with its public address, start with --profile turn all the same, or set WABI_TURN_ENABLED=false."; Color = 'Yellow' })
    } else {
      $lines.Add([pscustomobject]@{ Text = "  WABI_TURN_ENABLED is on in .env (set by you), but you chose not to run the bundled relay, so the command above does not start it. If WABI_TURN_URI points at this machine, start with --profile turn instead, or set WABI_TURN_ENABLED=false."; Color = 'Yellow' })
    }
  }
  if ((-not $Result.TurnEnabled) -and (-not $Result.RelayOn) -and $Result.RelayUriByHand -and $Result.RelayReason -eq "" -and -not $Result.RelayUriFault) {
    $lines.Add([pscustomobject]@{ Text = "  WABI_TURN_URI in .env looks like a relay you set yourself. To keep using it, set WABI_TURN_ENABLED=true in .env; later runs keep a value you set."; Color = 'Yellow' })
  }
  if ($Result.RelaySecretDiffers -and $Result.RelayUriByHand) {
    $lines.Add([pscustomobject]@{ Text = "  WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY. If WABI_TURN_URI is this machine's bundled relay, calls through it will fail; if it is another relay, this is expected."; Color = 'Yellow' })
  } elseif ($Result.RelaySecretDiffers -and $Result.TurnEnabled) {
    $lines.Add([pscustomobject]@{ Text = "  Warning: WABI_TURN_SECRET in .env (set by you) differs from TURN_HMAC_KEY, so the bundled relay would refuse the server's relay passwords. Delete WABI_TURN_SECRET unless it belongs to another relay."; Color = 'Yellow' })
  }
  if ($Result.RelayNewKey) {
    $lines.Add([pscustomobject]@{ Text = "  This script made a new TURN_HMAC_KEY. If your relay runs on another machine and uses that key, give it the new one."; Color = 'Yellow' })
  }
  if ($Result.RelayReason -eq "unsure" -or $Result.RelayReason -eq "hand-on") {
    foreach ($unsure in @($Result.RelayUnsure)) {
      if ($unsure.Text) {
        $lines.Add([pscustomobject]@{ Text = "  $($unsure.Text)"; Color = 'Yellow' })
        continue
      }
      $lines.Add([pscustomobject]@{ Text = "  This script is not certain what Compose makes of the $($unsure.Name) line in .env: $($unsure.Why). If the server does not start or calls do not use the relay, write the value itself there, as $($unsure.Name)=value, and run this script again. Put a value that has a `$ of its own in single quotes."; Color = 'Yellow' })
    }
    if ($Result.RelayOldUri) {
      $lines.Add([pscustomobject]@{ Text = "  WABI_TURN_URI in .env still has the address an earlier run wrote ($($Result.RelayOldUri)). If other devices reach this PC at another address now, change it there by hand."; Color = 'Yellow' })
    }
  }
  if (@($Result.RelayKept).Count -gt 0) {
    $lines.Add([pscustomobject]@{ Text = "  Kept as you wrote them in .env: $(@($Result.RelayKept) -join ', ')."; Color = 'White' })
  }
  foreach ($repeated in @($Result.RelayRepeated)) {
    $lines.Add([pscustomobject]@{ Text = "  $($repeated.Name) is on $($repeated.Count) lines in .env; this script changed none of them."; Color = 'Yellow' })
  }

  if ($Result['GoogleStunOn']) {
    $lines.Add([pscustomobject]@{ Text = "  Google STUN is on in frontend/.env. Builds made on this machine send each caller's network address to Google's STUN servers. To switch it off, set VITE_ENABLE_GOOGLE_STUN=false in frontend/.env and rebuild."; Color = 'Yellow' })
  }

  $lines.Add([pscustomobject]@{ Text = ""; Color = $null })
  $lines.Add([pscustomobject]@{ Text = "  2. Open the server:"; Color = 'White' })
  $lines.Add([pscustomobject]@{ Text = "     $($Result.BaseUrl)"; Color = 'Gray' })
  $lines.Add([pscustomobject]@{ Text = ""; Color = $null })
  $lines.Add([pscustomobject]@{ Text = "  3. The first account created becomes the admin."; Color = 'White' })
  $lines.Add([pscustomobject]@{ Text = ""; Color = $null })
  return $lines.ToArray()
}

Ensure-ProjectLayout -Root $OutputRoot

Write-Host ""
Write-Host "  Wabi Windows Server Setup" -ForegroundColor Cyan
Write-Host "  This generates server config files for container-based hosting."
Write-Host ""
Write-Host "  Checking prerequisites..."
Write-Host ""

$runtimeInfo = Get-ContainerRuntimeInfo -Preference $ContainerRuntime
Write-Ok "$($runtimeInfo.EngineLabel) installed"
Write-Ok "Compose available via $($runtimeInfo.ComposeDisplay)"

$resolvedDomain = Normalize-DomainValue -Value $Domain
if ($Domain -and $null -eq $resolvedDomain) {
  throw "The provided domain '$Domain' is invalid."
}

# A question without an answer leaves .env as it is: see Write-WabiEnvFiles.
$domainAnswered = -not [string]::IsNullOrWhiteSpace($Domain)

$detectedPublicIp = Get-DetectedPublicIp

if ($NonInteractive) {
  if ([string]::IsNullOrWhiteSpace($PublicIp)) {
    $PublicIp = $detectedPublicIp
  }
} else {
  if ([string]::IsNullOrWhiteSpace($Domain)) {
    $domainInput = Read-TrimmedLine "Do you have a public domain pointed at this server? (enter domain or 'no'; Enter keeps the one in .env, if there is one)"
    $candidateDomain = Normalize-DomainValue -Value $domainInput
    if ($null -eq $candidateDomain -and -not [string]::IsNullOrWhiteSpace($domainInput) -and $domainInput.ToLowerInvariant() -notin @("no", "n")) {
      Write-Warn "'$domainInput' does not look like a valid domain, so it was not used. This script keeps the address .env has, or uses localhost when there is none."
    }
    $domainAnswered = $null -ne $candidateDomain -and -not [string]::IsNullOrWhiteSpace($domainInput)
    $resolvedDomain = $candidateDomain
  }

  if ([string]::IsNullOrWhiteSpace($PublicIp)) {
    if ($detectedPublicIp) {
      if (Confirm-DefaultYes "Detected public IP $detectedPublicIp. Use it? [Y/n]") {
        $PublicIp = $detectedPublicIp
      }
    }
    if ([string]::IsNullOrWhiteSpace($PublicIp)) {
      $PublicIp = Read-TrimmedLine "Public IP for TURN/direct access (Enter keeps what .env has, or 127.0.0.1 when there is none)"
    }
  }

  if (-not $DisableTurn.IsPresent) {
    if (-not (Confirm-DefaultYes "Enable TURN profile for voice/video? [Y/n]")) {
      $DisableTurn = $true
    }
  }

  if ([string]::IsNullOrWhiteSpace($GiphyApiKey)) {
    $GiphyApiKey = Read-TrimmedLine "Optional Giphy API key (press Enter to skip)"
  }
}

$result = Write-WabiEnvFiles `
  -Root $OutputRoot `
  -ResolvedDomain $(if ($null -eq $resolvedDomain) { "" } else { $resolvedDomain }) `
  -ResolvedPublicIp $PublicIp `
  -EnableTurn (-not $DisableTurn.IsPresent) `
  -ResolvedGiphyApiKey $(if ($null -eq $GiphyApiKey) { "" } else { $GiphyApiKey }) `
  -Podman ($runtimeInfo.EngineCommand -eq "podman") `
  -DomainAnswered $domainAnswered

foreach ($nextStep in @(Get-WabiNextSteps -Result $result -ComposeDisplay $runtimeInfo.ComposeDisplay)) {
  if ($null -eq $nextStep.Color) {
    Write-Host $nextStep.Text
  } else {
    Write-Host $nextStep.Text -ForegroundColor $nextStep.Color
  }
}
