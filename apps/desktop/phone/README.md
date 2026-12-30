# Phala on the phone

The iPhone and Android app: the shared Chat (`../src/nsh/chat`) with what a
phone adds (`../ext/phone-host`). It has no proxy, and asks for no permission
the proxy would need.

```sh
node scripts/stage-phone.mjs   # from apps/desktop: puts the app in .nsh/phone
phone/share/build.sh .nsh/phone   # for iPhone: its share extension
nsh package .nsh/phone --target ios-simulator
```

The app's id is `com.phala.app`, here in `nsh.json` only. The staged test build
adds `.test`, so that it never takes the real app's place.

## What works, and where it was tested

A feature is done when both phones have it. "Emulator" is Android 14 and
"simulator" iPhone 17 with iOS 26.2, in the *Phone host* and *Phone iOS*
workflows. Nothing was tested on a real phone yet.

| Feature | Android emulator | iPhone simulator | Real phone |
| --- | --- | --- | --- |
| (filled in once both runs are green) | | | |

## What the simulator cannot show

| Needs a real iPhone | Why |
| --- | --- |
| Keys stay locked after a restart until the first unlock | The simulator's keychain has no hardware behind it and no passcode |
| Passkey that opens the chats | The site must name the app with its team, and the app must be signed with that domain |
| Notifications sent by the service | Apple's push needs a signed app and a key |
| Haptics, the camera, speed and memory | There is no such hardware |

It takes these records at Apple. None was made for this app yet:

1. The App ID `com.phala.app` in the company's team, with Associated Domains,
   Push Notifications and App Groups. The App ID `com.phala.app.Share` for the
   share extension, with App Groups, and the group `group.com.phala.app`.
2. A development certificate, the test iPhone's registration, and a provisioning
   profile for each of the two. A distribution certificate and profiles, for
   TestFlight later.
3. A key for push (APNs), kept by the service.
4. The app's record in App Store Connect, for TestFlight later.

For App Review, about the background mode `audio`: "Phala reads a reply aloud when
the user asks for it, and the reading goes on while the screen is off or another
app is in front."

And on `chat.phala.com`, which need no account at Apple or Google:

- `/.well-known/apple-app-site-association` names `<team>.com.phala.app`, the
  one id of the iPhone and Mac apps, under `webcredentials`. For Mac versions
  from before the change it also names `<team>.org.dstack.private-ai-proxy`.
  The apps carry the entitlement `webcredentials:chat.phala.com`.
- `/.well-known/assetlinks.json` names `com.phala.app` with the SHA-256 of the
  certificate that signs the Android app.
