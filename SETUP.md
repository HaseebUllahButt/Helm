# Set up Helm

- [Create your first Helm home](#create-your-first-helm-home) to connect your computers and phone.
- [Add a computer](#add-a-computer) to a Helm network you already use.
- [Add a phone or browser](#add-a-phone-or-browser) to control your computers.

## Create your first Helm home

Use an always-on Linux VM with a stable public IPv4 address and a user with
`sudo` access. Open TCP ports 80 and 443 in the VM firewall and cloud firewall.
Keep port 8787 private.

1. Install Caddy. On Ubuntu or Debian, run:

   ```bash
   sudo apt update
   sudo apt install caddy
   ```

2. [Install Helm](README.md#install-helm-on-linux-or-macos) as your regular user.
3. Run `helm setup` on the VM. Helm makes a free HTTPS address and configures
   Caddy. Enter your password if `sudo` asks.
4. Scan the code or open the private link that Helm prints.
   [See the iPhone and iPad steps](#add-a-phone-or-browser) if you want a Home Screen app.

Use `helm add controller` on the VM for a fresh link. Run `helm add pc` when
you are ready to connect another computer.

### Use your own domain

Point your domain at the VM and set up HTTPS to forward to
`127.0.0.1:8787`. Then run `helm setup https://helm.example.com` with your
own address. Helm uses the HTTPS setup you already have.

## Add a computer

1. [Install Helm](README.md#install-helm-on-linux-or-macos) on the new computer.
2. Open **Settings → Devices → Add a computer** in Helm, or run `helm add pc`
   on a joined computer.
3. Copy the join command and run it on the new computer. You can also run
   `helm join` and paste the private link. Use it within ten minutes.
4. Helm opens your browser signed in. Run `helm open` to open it again.
   Use `helm join <private-link> --no-open` to skip the browser.

### Windows

Use Windows Subsystem for Linux (WSL 2) to run Helm and your agents.
To control another computer from a Windows browser, [pair the browser](#add-a-phone-or-browser) instead.

1. [Install Ubuntu in WSL 2](https://learn.microsoft.com/windows/wsl/install).
2. Open Ubuntu. Run `systemctl --user show-environment > /dev/null`.
   If it fails, [enable systemd and restart WSL](https://learn.microsoft.com/windows/wsl/systemd).
3. Install Git, Node and npm inside Ubuntu. Check that `node -p process.platform` prints `linux`.
4. [Install Helm](README.md#install-helm-on-linux-or-macos) from your Ubuntu home folder.
   Use Ubuntu for the join command too.
5. Helm starts Ubuntu in the background when you sign in to Windows. You can close the Ubuntu terminal.
   If Helm cannot set up Windows sign-in, keep Ubuntu open. Run `helm start` in Ubuntu to try again.
   Run `helm open` to reopen your Windows browser. Run `helm service uninstall --serve` to remove automatic startup.
   Keep the computer awake and connected for phone access.

### Mac

Helm starts when you sign in. After you move or upgrade Node, run the installer
again to refresh the login service. If startup fails, run
`tail -n 50 ~/Library/Logs/helm/serve.log`.

## Add a phone or browser

1. Open **Settings → Devices → Pair another device** in Helm, or run
   `helm add controller` on a joined computer.
2. Scan the QR code or open the private link. Keep the link private.
   If it expires, make a new one.

On **Android**, open the link before you select **Install Helm app**.

On **iPhone or iPad**, follow these steps to use Helm from your Home Screen:

1. Update iOS or iPadOS to use Safari 17 or newer for [device keys](https://webkit.org/blog/14445/).
2. Open your Helm home address in Safari without the `#pair` part.
3. Tap **Share → Add to Home Screen**. Turn on **Open as Web App** if you see it. Tap **Add**.
4. Open Helm from your Home Screen. Safari and the app can have separate sign-ins.
5. Copy a fresh pairing link. Paste the full link into **Pairing link or code** in the app.
6. Tap **Pair this device**. Close Helm and open it again to check that it stayed signed in.

### Sign in again after you reinstall Helm

1. Pair once at your Helm website. Open **Settings → Devices → Save a passkey** on the phone.
2. Follow the prompt from your phone. Keep the passkey in your password manager.
3. If Helm asks you to pair again, open the same website. Tap **Sign in with a passkey** and unlock your phone.

A synced passkey can work on more than one phone. They share one entry in Devices.
To stop future sign-ins, tap **Remove passkey**. To sign out all those browsers too, remove that device.
If you lost the passkey, scan a new pairing code. Phone control needs its own setup only if you want agents to use your screen.

### Change the home screen icon

Open **Settings → App icon**. Choose a picture, check the square preview and tap **Save icon**.
Anyone who visits this Helm home can see it. Use **Restore default icon** to undo the change.
Close and reopen Helm. Android can take [a day or two to apply the icon](https://web.dev/articles/manifest-updates).
Open **Still see the old icon?** for steps on your phone.

## Add a second home

1. Prepare an always-on Linux VM with Caddy, open ports 80 and 443, and install Helm.
2. Run `helm add vm` on a joined computer.
3. Run the join command on the new VM. Helm sets up HTTPS for that VM.

To use your own HTTPS address, configure the proxy first and add
`--advertise https://helm2.example.com` to the join command.
Paired devices find the second home automatically.

## Check a setup problem

Run `helm doctor` on the home. If the public address fails, check that
TCP ports 80 and 443 are open and read the Caddy logs:

```bash
sudo journalctl -u caddy -n 50
```

If the local service fails or stops when you log out, run:

```bash
journalctl --user -u helm-serve -n 50
loginctl show-user "$(id -un)" -p Linger
```

If `Linger=no`, run `sudo loginctl enable-linger "$(id -un)"` to keep Helm
running when you log out. If `helm status` reports slow or failing connections
on Linux, run `helm network-repair`.
