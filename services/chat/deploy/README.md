# A test on real hardware

For a throwaway machine that is deleted afterwards. No production secret, no real chat and no published image is involved.

1. Build the image as an archive, from the repository's root.

   ```sh
   docker buildx build -f services/chat/deploy/Dockerfile \
     --output type=docker,dest=chat-service.tar -t phala-chat-service:test .
   ```

2. In `test-compose.yaml`, replace `INSTANCE` (twice, with the machine's public host for port 8080), `COMMIT`, and `GATEWAY_RELEASE` with the `measurements.json` of the release that the gateway runs. If the host is known only after the machine exists, update its compose once. The settings must be in the compose itself, so that they are measured.
3. Create the machine with TDX, 2 CPUs, 8 GB of memory, dstack OS 0.6.7 or later, `secure_time` on and that compose, plus whatever gives you a shell. Open port 8080; if the machine limits ports with a `port_policy`, keep 8090 in it, which the platform's command line needs. The chat service does not start at boot, because its image is not there yet; the database does.
4. Load the image and start the service on the machine:

   ```sh
   docker load -i chat-service.tar
   docker compose -p dstack -f <compose file> --profile chat up -d chat
   ```

5. Run the check from outside, in `services/chat`. The compose hash is the SHA-256 of the machine's `app-compose.json`, worked out before the start and not read from the machine.

   ```sh
   cargo run --example check -- https://<host> <compose hash> sealing-key
   docker restart <chat container>      # on the machine
   cargo run --example check -- https://<host> <compose hash> sealing-key --restarted
   ```

   It verifies the report up to Intel's root, sees that a wrong nonce and a wrong release are refused, times 1, 4 and 12 quotes at once, and after the restart sees a new sealing key and the old one refused. The report is kept as `sealing-key.report.json`.
6. Optionally, let one real reply be made. Pipe the key of a sign-in to a RedPill test account into the same command: `… sealing-key < key.txt`. It must come from the app's own sign-in: the service answers 401 to a plain API key, which may not read its account. It spends that account's credit, and the gateway must run a release from the settings.
7. Delete the machine.
