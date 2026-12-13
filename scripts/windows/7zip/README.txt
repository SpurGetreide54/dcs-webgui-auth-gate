7-Zip 26.06 (2026-11-06), 64-bit Windows, copied unchanged from the official
installer, which the project page https://www.7-zip.org/download.html links to:
https://github.com/ip7z/7zip/releases/download/26.06/7z2606-x64.exe
installer sha256 9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec
(the same value GitHub shows for that release asset)

7z.exe and 7z.dll are 7-Zip, under the licence in License.txt (GNU LGPL, with the
unRAR restriction). install.ps1 checks both files against pinned SHA-256 values
before it copies them next to the agent.
