# Troubleshooting

[简体中文](troubleshooting.md) | **English**

Go through this page when the client cannot connect, when a connection keeps dropping, or when security software blocks the installer or a bundled component. The client's messages are in Chinese; each row below gives the message as it appears and what it means.

## When connecting fails

The first line of the message on the sign-in page is the cause, and what follows says where to look. A connection is made in two stages, and the message tells you which one failed:

| Message | Meaning | What to do |
| --- | --- | --- |
| 无法解析域名 / 连接超时 / 拒绝了连接 (cannot resolve the domain / timed out / connection refused) | The control connection did not reach the service | Check the service address and port, that the server is up, and that the control port is open |
| 证书不受信任 / 指纹不匹配 / 证书已过期 (certificate not trusted / fingerprint mismatch / certificate expired) | TLS verification failed | For a self-signed certificate, enter the SHA256 fingerprint the installer printed; after a certificate change, use the new one; renew an expired certificate on the server |
| 服务凭据不正确 (wrong service token) | The service was reached and refused the token | Check the token; after several failures in a row the address is refused for a while |
| 版本不一致 (version mismatch) | The client and the service are on different versions | Upgrade as the sign-in page suggests |
| SSH 服务被拦截 / 找不到 / 没能启动 (SSH server blocked / missing / failed to start) | The token was accepted, but the local `ccdt-sshd.exe` or PowerShell could not run | If the message includes their output, act on it; if blocked or missing, see [Antivirus and SmartScreen](#antivirus-and-smartscreen) and check your security software's history first |
| 执行通道没有就绪 (execution channel not ready) | The token was accepted and the local SSH server started, but the service could not reach back to this computer through the execution channel | Follow the reason in the message if there is one; through a reverse proxy or a system proxy, make sure it allows several simultaneous connections to the same address |
| 本机 SSH 服务没有执行探测命令 (the local SSH server did not run the probe) | The execution channel is up, but the local SSH server did not run the probe command the service sent | Follow the "本机答复" (local reply): it is what the local shell or `ssh` said |
| 本机 OpenSSH 的默认 shell 是 … (the default shell of the local OpenSSH is …) | The system OpenSSH sets `DefaultShell` (registry `HKLM\SOFTWARE\OpenSSH`), and the bundled `ccdt-sshd.exe` uses it too | PowerShell, pwsh and Git Bash are handled by the client, and commands still run as cmd; for any other shell, delete the value or set it back |

## When a working connection drops

Nothing needs doing when the connection drops: the client stays where it is and reconnects by itself, for as long as it takes, then catches up on what happened meanwhile. A task that was running goes on in the service; only the command that was executing on the computer at that moment fails, which Claude sees and deals with, and later commands wait for the computer to come back.

A task stops only after the computer has been away for more than 5 minutes (`PROXY_GRACE_SECONDS` on the server changes this). Back in the session, the "continue" button at the lower right of the message box takes it up again without writing anything; the same goes for a task stopped by hand. Choosing "Disconnect" or quitting the client ends a task at once.

The client checks every 15 seconds that the service is still there and, after about 45 seconds without any answer, treats the connection as lost; the service does the same for the client. It returns to the sign-in page only when the service refuses it outright (wrong token, another version).

To find which part of the way failed, compare both records:

- **Client**: `client.log` under "Settings → About and updates → Open log folder". For each connection it records when it was made, when it ended, whether the window or the service side ended it first, and why. It contains no credentials, conversations or commands.
- **Server**: `sudo docker logs <container> 2>&1 | grep Connection`. For each connection it records which computer it was, the address it came from, how long it lasted and how it ended. `no heartbeat answer for 45s` means the service got no answer from the client; `code 1006` means the other side went away without saying so, usually somewhere on the network, a proxy or a reverse proxy in between.

When connecting through a proxy or a reverse proxy, make sure it does not cut connections that carry little data for a long time; see [nginx as a reverse proxy](../deploy/nginx.md) (in Chinese) for nginx.

## Antivirus and SmartScreen

Three things about the client can draw the attention of security software: the main program is not code-signed; while connected it runs an SSH service that listens on this machine only, through which Claude's commands run on this computer; and port forwarding connects to services on this computer or its network on behalf of the server. The project never changes the settings of any security software. Security software may ask with a popup, or block without asking, and then the feature just fails with no notice: when something fails for no clear reason, first look for a record of it in your security software's protection history. When something is blocked, check it by the case below and allow only the specific file.

| Case | What you see | What to do |
| --- | --- | --- |
| Installing, first run, in-app upgrade | "Windows protected your PC", or security software warns of an unknown publisher | The installer is not code-signed. Check that it comes from the [releases page](https://github.com/sun168567/cc-desk-tunnel/releases/latest) and verify it against `SHA256SUMS`, then choose "More info → Run anyway" or allow it in your security software |
| A bundled component quarantined or blocked | Sign-in says the SSH service couldn't start, was blocked or is missing | See [Check and allow](#check-and-allow) below |
| Claude's commands trigger behavior protection | Security software pops up because `pwsh.exe`, `bash.exe` or `sshd-session.exe` runs a script, changes the registry, creates a scheduled task or downloads a file; the command waits for your answer or times out. It may also block without a popup: the command reports “Access is denied”, a program exits as soon as it starts, or a file just written is gone | When you are at the computer, allow or deny by the actual action the popup names; for a silent block, see in the protection history which program did what before deciding. If the same kind of action keeps prompting, you can trust `sshd-session.exe` and `pwsh.exe` in your security software, at the cost that commands run through them are no longer checked by behavior protection. While you are away nobody answers the popup, and the command waits until it times out |
| Port forwarding | Connections to the forwarded port on the server are closed at once (the only sign when it blocks without asking), or security software or a firewall asks whether CC Desk Tunnel may connect to an address | It is `CC Desk Tunnel.exe` (or `ccdt`'s `node.exe`) itself that connects to the target; no other program is started and no port is opened on this computer. Allow it once you have checked that the target is one you set. If nothing asked and it still fails, first open the target in a browser or with `curl` on this computer to make sure it is running, then check the protection history or the firewall log. Endpoint security on a work computer may forbid such connections; ask your IT first |
| Installing `ccdt` with one command | `irm … \| iex` is flagged as a suspicious script | Download `install-ccdt.ps1` from the releases page and read it before running it, or follow [manual installation](cli.md#手动安装) (in Chinese); the desktop client already bundles `ccdt` |

### Check and allow

1. Find the exact file that was blocked in your security software's protection history or quarantine.
2. Check where it came from. The bundled components are under the install folder `%LOCALAPPDATA%\Programs\CC Desk Tunnel\resources\`; right-click → Properties → Digital Signatures:
   - `vendor\openssh\ccdt-sshd.exe` (the official `sshd.exe`, renamed), `sshd-session.exe`, `ssh-keygen.exe` and `vendor\pwsh\pwsh.exe` are the official releases of OpenSSH and PowerShell 7, signed by Microsoft Corporation;
   - `ccdt\node.exe` is signed by the OpenJS Foundation;
   - `CC Desk Tunnel.exe` is not signed; verify the installer against `SHA256SUMS`.
3. Make an exception only for the files you checked. In Windows Security, add the file under "Virus & threat protection → Manage settings → Exclusions"; other security software usually calls it a trust zone or allowlist. Restore a quarantined file from quarantine, or reinstall.
4. Do not disable your antivirus or exclude a whole drive. Some security software remembers an exception by the file's contents, so after an upgrade you may need to allow it again.

If in doubt, [build from source](../README.en.md#building-from-source).
