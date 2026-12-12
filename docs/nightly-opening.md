## Opening Foom

### Windows x64 nightlies

Windows builds are unsigned. Before running the installer or extracting the
ZIP, use `Get-FileHash FILE` in PowerShell and compare the hash with the matching
filename in this nightly’s `SHA256SUMS`. Stop if they differ.

Run the file ending in `Setup.exe`, or extract the entire Windows ZIP and open
`Foom.exe`. If SmartScreen warns, choose **More info → Run anyway** only if
you trust the verified download.

### Linux x64 ZIP

Extract the entire ZIP. In a graphical desktop session, open a terminal in the
extracted folder and run `./Foom`. On Ubuntu 24.04, this command installs the
required runtime libraries.

```sh
sudo apt install libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 libxtst6 libatk-bridge2.0-0t64
```

Keep Chromium’s sandbox enabled.

#### Ubuntu 24.04 sandbox setup

Stock Ubuntu 24.04 restricts user namespaces for unfamiliar executables. If
launch reports “No usable sandbox”, install this application-specific AppArmor
profile. Run these commands from the extracted folder containing `Foom` and keep
the app at the fixed path below.

```sh
sudo install -d /opt/foom-nightly
sudo cp -a . /opt/foom-nightly/
sudo tee /etc/apparmor.d/foom-nightly > /dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile foom-nightly /opt/foom-nightly/Foom flags=(unconfined) {
  userns,
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/foom-nightly
/opt/foom-nightly/Foom
```

When upgrading from an older nightly with the lowercase `foom` executable, re-run the profile steps above so AppArmor matches `/opt/foom-nightly/Foom`.

This permits Foom to create Chromium's sandbox. The profile's `unconfined` flag
is AppArmor's application mode. Electron's renderer sandbox remains enabled.
See [Ubuntu's user-namespace guidance](https://documentation.ubuntu.com/release-notes/24.04/).
For subsequent ZIP builds, quit Foom and copy the new extracted contents to the
same installation directory before launching.

### Local ad-hoc macOS builds only

Published macOS DMGs are Developer ID signed, notarized and stapled. Skip this
step for those downloads, including nightlies.

If Gatekeeper reports a quarantined ad-hoc build you made yourself as “damaged”,
run `xattr -dr com.apple.quarantine Foom.app` in the folder containing your
local build, then open `Foom.app`.
