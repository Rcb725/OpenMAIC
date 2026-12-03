param(
  [string]$Language = 'zh-CN',
  [string]$InputFile = ''
)

$ErrorActionPreference = 'Stop'

function Write-Protocol([hashtable]$Message) {
  [Console]::Out.WriteLine(($Message | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}

try {
  Add-Type -AssemblyName System.Speech

  # Match the Windows PowerShell host to the JavaScript bridge. On Chinese
  # Windows PowerShell otherwise decodes child JSON in the ANSI code page and
  # corrupts Chinese transcription.
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)

  $requested = [System.Globalization.CultureInfo]::GetCultureInfo($Language)
  $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  $recognizer = $installed | Where-Object { $_.Culture.Name -eq $requested.Name } | Select-Object -First 1
  if (-not $recognizer) {
    $languageRoot = $requested.TwoLetterISOLanguageName
    $recognizer = $installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $languageRoot } | Select-Object -First 1
  }
  if (-not $recognizer) {
    $recognizer = $installed | Select-Object -First 1
  }
  if (-not $recognizer) {
    throw 'No Windows speech recognition engine is installed. Add a speech pack in Windows Settings.'
  }

  $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($recognizer.Culture)
  try {
    $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
    if ($InputFile) {
      $engine.SetInputToWaveFile($InputFile)
    } else {
      $engine.SetInputToDefaultAudioDevice()
    }

    $state = [hashtable]::Synchronized(@{ finished = $false; failure = '' })
    $engine.add_SpeechRecognized({
      param($sender, $eventArgs)
      if ($eventArgs.Result -and $eventArgs.Result.Text) {
        Write-Protocol @{
          type = 'result'
          text = $eventArgs.Result.Text
          confidence = $eventArgs.Result.Confidence
        }
      }
    })
    $engine.add_RecognizeCompleted({
      param($sender, $eventArgs)
      if ($eventArgs.Error) {
        $state.failure = $eventArgs.Error.Message
      }
      $state.finished = $true
    })

    Write-Protocol @{
      type = 'started'
      engine = 'windows'
      language = $engine.RecognizerInfo.Culture.Name
    }

    if ($InputFile) {
      # SpeechRecognized already reported the result. Recognize() returns the
      # same event's result, so emitting it again would duplicate the phrase.
      $null = $engine.Recognize()
    } else {
      $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
      while (-not $state.finished) {
        Start-Sleep -Milliseconds 100
      }
    }

    if ($state.failure) {
      Write-Protocol @{ type = 'error'; message = $state.failure }
    }
  } finally {
    $engine.Dispose()
  }
} catch {
  Write-Protocol @{ type = 'error'; message = $_.Exception.Message }
  exit 1
}
