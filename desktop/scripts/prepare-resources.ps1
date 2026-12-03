$ErrorActionPreference = 'Stop'

$desktop = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $desktop
$runtime = Join-Path $desktop 'resources\runtime'
$images = Join-Path $runtime 'images'

New-Item -ItemType Directory -Force -Path $images | Out-Null
Copy-Item -LiteralPath (Join-Path $repo 'docker-compose.defaults.env') -Destination (Join-Path $runtime 'docker-compose.defaults.env') -Force

docker image inspect openmaic-openmaic:latest | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'The OpenMAIC image is not available locally.' }
docker image inspect postgres:16-alpine | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'The PostgreSQL image is not available locally.' }

docker save -o (Join-Path $images 'openmaic.tar') openmaic-openmaic:latest
if ($LASTEXITCODE -ne 0) { throw 'Failed to export the OpenMAIC image.' }

docker save -o (Join-Path $images 'postgres.tar') postgres:16-alpine
if ($LASTEXITCODE -ne 0) { throw 'Failed to export the PostgreSQL image.' }

Write-Host 'Desktop runtime resources prepared.'
