# Upgrading

Most releases need only "Update now" on `/admin/update`. See
[A/B Self-Update](A-B-Self-Update.md).<br>A release listed here needs
manual steps as well.

## 1.5.0-alpha to 1.6.0-alpha

See
[Upgrading from 1.5.0-alpha to 1.6.0-alpha](Upgrading-1.5.0-alpha-to-1.6.0-alpha.md).

## Installing by hand

Use this when `/admin/update` cannot install a release, for example
because it cannot verify the signature.

Do [step 1](Upgrading-1.5.0-alpha-to-1.6.0-alpha.md#1-check-where-your-data-is)
first. Unpack the full auth-gate archive of the release, for example
[auth-gate-1.6.0-alpha.tar.gz](https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases/download/1.6.0-alpha/auth-gate-1.6.0-alpha.tar.gz),
into an empty folder. Replace `<that folder>` below:

```
cd /var/www/dcs-webgui-auth-gate
# pick the slot that is not running
NEW=b; [ "$(cat active-slot)" = b ] && NEW=a
sudo rm -rf "releases/$NEW"
sudo cp -r <that folder> "releases/$NEW"
sudo chown -R dcs-webgui-auth-gate:dcs-webgui-auth-gate "releases/$NEW"
printf %s "$NEW" | sudo tee active-slot
cd <that folder>
sudo sh scripts/linux/install.sh --short
```

Then do
[step 4](Upgrading-1.5.0-alpha-to-1.6.0-alpha.md#4-run-the-installer-on-the-windows-host)
with the matching agent zip.
