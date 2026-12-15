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
4. Run `helm open` on the new computer to open the app signed in.

## Add a phone or browser

1. Open **Settings → Devices → Pair another device** in Helm, or run
   `helm add controller` on a joined computer.
2. Scan the QR code or open the private link. Keep the link private.
   If it expires, make a new one.

On **Android**, open the link before you select **Install Helm app**.

On **iPhone or iPad**, follow these steps to use Helm from your Home Screen:

1. Copy the full pairing link.
2. Open your Helm home address in Safari.
3. Tap **Share → Add to Home Screen**.
4. Open Helm from your Home Screen. Paste the link into **Pairing link or code**.
5. Tap **Pair this device**.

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
