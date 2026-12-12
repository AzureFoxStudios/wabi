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

  if ($next.StartsWith("https://")) {
    $next = $next.Substring(8)
  } elseif ($next.StartsWith("http://")) {
    $next = $next.Substring(7)
  }

  $slashIndex = $next.IndexOf("/")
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
  $comment = $text.IndexOf(' #')
  if ($comment -ge 0) { $text = $text.Substring(0, $comment) }
  return $text.Trim()
}

# Every line of a .env file as an object with Raw (the line exactly as
# written), Name and Value (the text after the first '=', before
# ConvertFrom-EnvValue). A line is named the way Compose names it: optional
# leading blanks, an optional "export ", the name, optional blanks, then '='.
# Comment lines and blank lines get no Name. ReadAllLines handles a byte-order
# mark under Windows PowerShell 5.1 and PowerShell 7; it needs a full path.
function Read-WabiEnvLines {
  param([string]$Path)
  foreach ($raw in [System.IO.File]::ReadAllLines($Path)) {
    $match = [regex]::Match($raw, '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$')
    if ($match.Success) {
      [pscustomobject]@{ Raw = $raw; Name = $match.Groups[1].Value; Value = $match.Groups[2].Value }
    } else {
      [pscustomobject]@{ Raw = $raw; Name = $null; Value = $null }
    }
  }
}

function Write-WabiEnvFiles {
  param(
    [string]$Root,
    [string]$ResolvedDomain,
    [string]$ResolvedPublicIp,
    [bool]$EnableTurn,
    [string]$ResolvedGiphyApiKey
  )

  # A full path, so [System.IO.File] calls do not resolve against the process's
  # working directory, which can differ from PowerShell's location.
  $Root = (Resolve-Path -LiteralPath $Root).ProviderPath
  $envPath = Join-Path $Root ".env"
  $frontendEnvPath = Join-Path $Root "frontend/.env"
  $caddyPath = Join-Path $Root "Caddyfile"

  $jwtSecret = New-SecretBase64
  $turnSecret = New-SecretBase64

  $hasDomain = -not [string]::IsNullOrWhiteSpace($ResolvedDomain)
  if ($hasDomain) {
    $baseUrl = "https://$ResolvedDomain"
    $turnRealm = $ResolvedDomain
  } else {
    $baseUrl = "http://localhost:3000"
    $turnRealm = if ([string]::IsNullOrWhiteSpace($ResolvedPublicIp)) { "127.0.0.1" } else { $ResolvedPublicIp }
  }

  $allowedOrigins = "$baseUrl,https://tauri.localhost,tauri://localhost"
  $viteTurnServer = if ([string]::IsNullOrWhiteSpace($ResolvedPublicIp)) { "127.0.0.1" } else { $ResolvedPublicIp }
  $turnProfileEnabled = if ($EnableTurn) { "true" } else { "false" }

  # The server's call relay (WABI_TURN_ENABLED) is switched on only when the
  # relay was chosen and the address other devices are given is one they can
  # reach: not loopback, private, carrier-shared (CGNAT), link-local or multicast.
  # TryParse also accepts shorthand such as 8.8.8 or 134744072 and IPv6 zone ids
  # such as %5, which coturn or the server refuse, so the address must also be
  # written the plain way: the parsed address printed back gives the same text.
  $relayParts = $viteTurnServer -split '/', 2
  $relayHostText = $relayParts[0].Trim()
  $relayAddress = $null
  $relayParsed = [System.Net.IPAddress]::TryParse($relayHostText, [ref]$relayAddress)
  $relayUsable = $false
  $relayPrivate = $false
  $relayIsIPv6 = $false
  $relayNotPlain = $false
  if ($relayParsed) {
    $relayIsIPv6 = $relayAddress.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6
    # ScopeId throws for IPv4 addresses, so it is read only for IPv6.
    $relayPlain = ($relayAddress.ToString() -eq $relayHostText) -and
      ((-not $relayIsIPv6) -or ($relayAddress.ScopeId -eq 0))
    if ($relayPlain -and $relayParts.Count -gt 1) {
      # TURN_EXTERNAL_IP may be "public/private"; coturn checks the second part too.
      $relayInnerText = $relayParts[1].Trim()
      $relayInner = $null
      $relayPlain = [System.Net.IPAddress]::TryParse($relayInnerText, [ref]$relayInner) -and
        ($relayInner.ToString() -eq $relayInnerText) -and
        (($relayInner.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetworkV6) -or ($relayInner.ScopeId -eq 0))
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
      $relayReserved = $relayReserved -or $relayAddress.IsIPv6Multicast -or $relayAddress.IsIPv4MappedToIPv6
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
    $generatedTurnUri = if ($relayIsIPv6) { "turn:[${relayHostText}]:3478" } else { "turn:${relayHostText}:3478" }
  }

  # Relay lines already in .env. A value the operator wrote by hand is never
  # changed: it is carried over as it is. SETUP_WINDOWS_CALL_RELAY_SWITCH and
  # SETUP_WINDOWS_CALL_RELAY_URI record what this script itself wrote, so a later
  # run changes only those values. WABI_TURN_SECRET is never written by this script.
  # A relay name on more than one line counts as written by hand: none of those
  # lines is changed, and the checks below use the last value.
  $relayNames = @('WABI_TURN_ENABLED', 'WABI_TURN_URI', 'WABI_TURN_SECRET',
    'SETUP_WINDOWS_CALL_RELAY_SWITCH', 'SETUP_WINDOWS_CALL_RELAY_URI')
  $existingRelay = @{}
  $relayRaw = @{}
  $relayCount = @{}
  foreach ($name in $relayNames) { $relayRaw[$name] = @(); $relayCount[$name] = 0 }
  if (Test-Path -LiteralPath $envPath) {
    foreach ($entry in @(Read-WabiEnvLines $envPath)) {
      if ($null -eq $entry.Name) { continue }
      foreach ($name in $relayNames) {
        # Names are case-sensitive, as Compose and the server read them.
        if ($entry.Name -ceq $name) {
          $existingRelay[$name] = $entry.Value
          $relayRaw[$name] += $entry.Raw
          $relayCount[$name] += 1
        }
      }
    }
  }
  $relayRepeated = @()
  foreach ($name in $relayNames) {
    if ($relayCount[$name] -gt 1) { $relayRepeated += [pscustomobject]@{ Name = $name; Count = $relayCount[$name] } }
  }
  $enabledRepeated = $relayCount['WABI_TURN_ENABLED'] -gt 1
  $uriRepeated = $relayCount['WABI_TURN_URI'] -gt 1
  $switchMarkRepeated = $relayCount['SETUP_WINDOWS_CALL_RELAY_SWITCH'] -gt 1
  $uriMarkRepeated = $relayCount['SETUP_WINDOWS_CALL_RELAY_URI'] -gt 1
  $hasEnabled = $existingRelay.ContainsKey('WABI_TURN_ENABLED')
  $hasUri = $existingRelay.ContainsKey('WABI_TURN_URI')
  $hasSecret = $existingRelay.ContainsKey('WABI_TURN_SECRET')
  $enabledText = (ConvertFrom-EnvValue $existingRelay['WABI_TURN_ENABLED']).ToLowerInvariant()
  $uriText = ConvertFrom-EnvValue $existingRelay['WABI_TURN_URI']
  $secretText = ConvertFrom-EnvValue $existingRelay['WABI_TURN_SECRET']
  # A mark on more than one line is not this script's: what it marks counts as hand-written.
  $markSwitch = if ($switchMarkRepeated) { "" } else { (ConvertFrom-EnvValue $existingRelay['SETUP_WINDOWS_CALL_RELAY_SWITCH']).ToLowerInvariant() }
  $markUri = if ($uriMarkRepeated) { "" } else { ConvertFrom-EnvValue $existingRelay['SETUP_WINDOWS_CALL_RELAY_URI'] }

  # Values the server refuses to start with stop the script before anything is written.
  if ($hasEnabled -and $enabledText -notin @('true', 'false', '1', '0')) {
    throw "WABI_TURN_ENABLED in .env is '$($existingRelay['WABI_TURN_ENABLED'])'. The server refuses to start unless it is true or false. Fix or delete that line and run this script again."
  }

  $enabledByHand = $hasEnabled -and ($enabledRepeated -or -not (($markSwitch -in @('true', 'false')) -and ($enabledText -eq $markSwitch)))
  $uriByHand = $hasUri -and ($uriRepeated -or [string]::IsNullOrEmpty($markUri) -or ($uriText -ne $markUri))
  # A kept relay line is written back exactly as it was, every line of it.
  $keptEnabledLines = $relayRaw['WABI_TURN_ENABLED'] -join "`n"
  $keptUriLines = $relayRaw['WABI_TURN_URI'] -join "`n"
  $relayKept = @()
  if ($hasSecret) { $relayKept += 'WABI_TURN_SECRET' }
  $relayMarks = @()
  $relayReason = ""

  if ($enabledByHand) {
    # The operator's switch, URI and secret stay exactly as written.
    $handLines = @('WABI_TURN_ENABLED')
    if ($uriByHand) { $handLines += 'WABI_TURN_URI' }
    $relayKept = $handLines + $relayKept
    $relayEnabledLine = $keptEnabledLines
    $relayOn = $enabledText -in @('true', '1')
    $turnUri = if ($hasUri) { $uriText } else { "" }
    $turnUriLine = $keptUriLines
    if ($hasUri -and -not $uriByHand) { $relayMarks += "SETUP_WINDOWS_CALL_RELAY_URI=$markUri" }
    if ($relayOn -and [string]::IsNullOrWhiteSpace($uriText)) {
      throw "WABI_TURN_ENABLED is true in .env but WABI_TURN_URI is empty or missing, and the server refuses to start like that. Set WABI_TURN_URI (for example turn:<public IP>:3478) or set WABI_TURN_ENABLED=false, and run this script again."
    }
    if ($relayOn -and $hasSecret -and [string]::IsNullOrWhiteSpace($secretText)) {
      throw "WABI_TURN_ENABLED is true in .env but WABI_TURN_SECRET is empty, and the server refuses to start like that. Delete the WABI_TURN_SECRET line (TURN_HMAC_KEY is used instead) or set WABI_TURN_ENABLED=false, and run this script again."
    }
    $relayReason = if ($relayOn) { "hand-on" } else { "hand-off" }
  } else {
    # This script owns the switch.
    $relayOn = $serverRelayOn
    if ($relayOn -and $hasSecret -and [string]::IsNullOrWhiteSpace($secretText)) {
      $relayOn = $false
      $relayReason = "secret-empty"
    } elseif ($relayOn -and $hasSecret -and $secretText -ne $turnSecret) {
      $relayOn = $false
      $relayReason = "secret-differs"
    } elseif ($relayOn -and $uriByHand -and (($markSwitch -ne 'true') -or [string]::IsNullOrWhiteSpace($uriText))) {
      $relayOn = $false
      $relayReason = "uri-by-hand"
    }
    $relayEnabledValue = if ($relayOn) { "true" } else { "false" }
    $relayEnabledLine = "WABI_TURN_ENABLED=$relayEnabledValue"
    if (-not $switchMarkRepeated) { $relayMarks += "SETUP_WINDOWS_CALL_RELAY_SWITCH=$relayEnabledValue" }
    if ($uriByHand) {
      $relayKept = @('WABI_TURN_URI') + $relayKept
      $turnUri = $uriText
      $turnUriLine = $keptUriLines
    } elseif ($relayOn) {
      $turnUri = $generatedTurnUri
      $turnUriLine = "WABI_TURN_URI=$turnUri"
      if (-not $uriMarkRepeated) { $relayMarks += "SETUP_WINDOWS_CALL_RELAY_URI=$turnUri" }
    } else {
      # No WABI_TURN_URI line when the relay is off; the server does not read it then.
      $turnUri = ""
      $turnUriLine = ""
    }
  }
  $turnSecretLine = $relayRaw['WABI_TURN_SECRET'] -join "`n"
  # Marks on more than one line stay as they were.
  if ($switchMarkRepeated) { $relayMarks += $relayRaw['SETUP_WINDOWS_CALL_RELAY_SWITCH'] }
  if ($uriMarkRepeated) { $relayMarks += $relayRaw['SETUP_WINDOWS_CALL_RELAY_URI'] }
  $relayMarkLines = $relayMarks -join "`n"
  # The server signs with WABI_TURN_SECRET when it is set; coturn checks TURN_HMAC_KEY.
  $relaySecretDiffers = $relayOn -and $hasSecret -and ($secretText -ne $turnSecret)

  New-Item -ItemType Directory -Force -Path (Join-Path $Root "data") | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $Root "uploads") | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $Root "plugins") | Out-Null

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

TURN_EXTERNAL_IP=$viteTurnServer
TURN_REALM=$turnRealm
TURN_HMAC_KEY=$turnSecret
$relayEnabledLine
$turnUriLine
$turnSecretLine
$relayMarkLines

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
VITE_TURN_SERVER=$viteTurnServer
VITE_TURN_PORT=3478
VITE_USE_TURNS=false
VITE_ENABLE_GOOGLE_STUN=true
VITE_SOCKET_URL=
VITE_GIPHY_API_KEY=$ResolvedGiphyApiKey
"@

  $frontendEnvContent = @"
VITE_SOCKET_URL=
VITE_GIPHY_API_KEY=$ResolvedGiphyApiKey
VITE_TURN_SERVER=$viteTurnServer
VITE_TURN_PORT=3478
VITE_USE_TURNS=false
VITE_ENABLE_GOOGLE_STUN=true
VITE_VIDEO_COMPRESSION_CLIENT_METRICS=false
"@

  if ($hasDomain) {
    $caddyContent = @"
$ResolvedDomain {
    @backend {
        path /socket.io/* /api/* /uploads/* /health /health/*
    }
    reverse_proxy @backend localhost:8080
    reverse_proxy localhost:3000
}

gateway.$ResolvedDomain {
    reverse_proxy localhost:8095
}
"@
  } else {
    $caddyContent = @"
:80 {
    @backend {
        path /socket.io/* /api/* /uploads/* /health /health/*
    }
    reverse_proxy @backend localhost:8080
    reverse_proxy localhost:3000
}

# Optional gateway host template:
# gateway.example.com {
#     reverse_proxy localhost:8095
# }
"@
  }

  Set-Content -Path $envPath -Value $envContent -Encoding UTF8
  Set-Content -Path $frontendEnvPath -Value $frontendEnvContent -Encoding UTF8
  Set-Content -Path $caddyPath -Value $caddyContent -Encoding UTF8

  Write-Ok ".env"
  Write-Ok "frontend/.env"
  Write-Ok "Caddyfile"

  return @{
    BaseUrl = $baseUrl
    TurnEnabled = $EnableTurn
    HasDomain = $hasDomain
    RelayOn = $relayOn
    RelayUri = $turnUri
    RelayReason = $relayReason
    RelayKept = $relayKept
    RelaySecretDiffers = $relaySecretDiffers
    RelayNotPlain = $relayNotPlain
    RelayPrivate = $relayPrivate
    RelayAddress = $relayHostText
    RelayRepeated = $relayRepeated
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

  if ($Result.TurnEnabled) {
    $lines.Add([pscustomobject]@{ Text = "     $ComposeDisplay --profile turn up -d --build"; Color = 'Gray' })
  } else {
    $lines.Add([pscustomobject]@{ Text = "     $ComposeDisplay up -d --build"; Color = 'Gray' })
  }

  $lines.Add([pscustomobject]@{ Text = ""; Color = $null })
  if ($Result.RelayReason -eq "hand-on") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: on at $($Result.RelayUri). WABI_TURN_ENABLED in .env is on (set by you); this script left the relay lines as they were."; Color = 'White' })
    if ($Result.RelaySecretDiffers -and $Result.TurnEnabled) {
      $lines.Add([pscustomobject]@{ Text = "  Warning: WABI_TURN_SECRET in .env (set by you) differs from TURN_HMAC_KEY, which this script writes new on every run, so the bundled relay would refuse the server's relay passwords. Delete WABI_TURN_SECRET unless it belongs to another relay."; Color = 'Yellow' })
    }
  } elseif ($Result.RelayReason -eq "hand-off") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_ENABLED in .env is off (set by you); this script left it as it was."; Color = 'White' })
  } elseif ($Result.RelayReason -eq "secret-empty") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_SECRET in .env (set by you) is empty, and the server treats that as no secret. Delete that line (TURN_HMAC_KEY is used instead) and run this script again."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "secret-differs") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_SECRET in .env (set by you) differs from TURN_HMAC_KEY, which this script writes new on every run, so the bundled relay would refuse the server's relay passwords. Delete WABI_TURN_SECRET and run this script again."; Color = 'Yellow' })
  } elseif ($Result.RelayReason -eq "uri-by-hand") {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. WABI_TURN_URI in .env is set by you but WABI_TURN_ENABLED is not. If that address is right, set WABI_TURN_ENABLED=true in .env yourself; later runs of this script keep it."; Color = 'Yellow' })
  } elseif ($Result.RelayOn) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: on at $($Result.RelayUri). Open UDP and TCP port 3478 and UDP ports 49160-49200 to this PC. A Cloudflare tunnel does not carry these ports. If calls get slower, set WABI_TURN_ENABLED=false in .env; later runs of this script keep a value you set by hand."; Color = 'White' })
  } elseif ($Result.TurnEnabled -and $Result.RelayNotPlain) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. $($Result.RelayAddress) is not written as a plain IP address, and the relay or the server would refuse it. Run this script again with -PublicIp <your public IP>, written the usual way (for example 203.0.113.5)."; Color = 'Yellow' })
  } elseif ($Result.TurnEnabled -and $Result.RelayPrivate) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. $($Result.RelayAddress) is a private address, so only devices on this network could reach the relay. Run this script again with -PublicIp <your public IP>."; Color = 'Yellow' })
  } elseif ($Result.TurnEnabled) {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. $($Result.RelayAddress) is not an address other devices can reach. Run this script again with -PublicIp <your public IP>."; Color = 'Yellow' })
  } else {
    $lines.Add([pscustomobject]@{ Text = "  Call relay: off. You chose not to run one. 1:1 calls between different networks fall back to this server after a few seconds; direct-only calls, direct DMs and direct file sends between different home networks may not connect."; Color = 'White' })
  }
  if (@($Result.RelayKept).Count -gt 0) {
    $lines.Add([pscustomobject]@{ Text = "  Kept as you wrote them in .env: $(@($Result.RelayKept) -join ', ')."; Color = 'White' })
  }
  foreach ($repeated in @($Result.RelayRepeated)) {
    $lines.Add([pscustomobject]@{ Text = "  $($repeated.Name) is on $($repeated.Count) lines in .env; this script changed none of them."; Color = 'Yellow' })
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

$detectedPublicIp = Get-DetectedPublicIp

if ($NonInteractive) {
  if ([string]::IsNullOrWhiteSpace($PublicIp)) {
    $PublicIp = if ($detectedPublicIp) { $detectedPublicIp } else { "127.0.0.1" }
  }
} else {
  if ([string]::IsNullOrWhiteSpace($Domain)) {
    $domainInput = Read-TrimmedLine "Do you have a public domain pointed at this server? (enter domain or 'no')"
    $candidateDomain = Normalize-DomainValue -Value $domainInput
    if ($null -eq $candidateDomain -and -not [string]::IsNullOrWhiteSpace($domainInput) -and $domainInput.ToLowerInvariant() -notin @("no", "n")) {
      Write-Warn "'$domainInput' does not look like a valid domain. Continuing with localhost/direct mode."
      $candidateDomain = ""
    }
    $resolvedDomain = $candidateDomain
  }

  if ([string]::IsNullOrWhiteSpace($PublicIp)) {
    if ($detectedPublicIp) {
      if (Confirm-DefaultYes "Detected public IP $detectedPublicIp. Use it? [Y/n]") {
        $PublicIp = $detectedPublicIp
      }
    }
    if ([string]::IsNullOrWhiteSpace($PublicIp)) {
      $PublicIp = Read-TrimmedLine "Public IP for TURN/direct access (blank for 127.0.0.1)"
    }
    if ([string]::IsNullOrWhiteSpace($PublicIp)) {
      $PublicIp = "127.0.0.1"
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

if ([string]::IsNullOrWhiteSpace($PublicIp)) {
  $PublicIp = "127.0.0.1"
}

$result = Write-WabiEnvFiles `
  -Root $OutputRoot `
  -ResolvedDomain $(if ($null -eq $resolvedDomain) { "" } else { $resolvedDomain }) `
  -ResolvedPublicIp $PublicIp `
  -EnableTurn (-not $DisableTurn.IsPresent) `
  -ResolvedGiphyApiKey $(if ($null -eq $GiphyApiKey) { "" } else { $GiphyApiKey })

foreach ($nextStep in @(Get-WabiNextSteps -Result $result -ComposeDisplay $runtimeInfo.ComposeDisplay)) {
  if ($null -eq $nextStep.Color) {
    Write-Host $nextStep.Text
  } else {
    Write-Host $nextStep.Text -ForegroundColor $nextStep.Color
  }
}
