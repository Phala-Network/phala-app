# Phala on the phone

The iPhone and Android app: the shared Chat (`../src/nsh/chat`) with what a
phone adds (`../ext/phone-host`). It has no proxy, and asks for no permission
the proxy would need.

```sh
node scripts/stage-phone.mjs   # from apps/desktop: puts the app in .nsh/phone
phone/share/build.sh .nsh/phone   # for iPhone: its share extension
nsh package .nsh/phone --target ios-simulator
```

This is the demo, with sample data. `node scripts/stage-phone.mjs --service <settings.json>`
puts the app with the real sign-in and service in `.nsh/phone-service`; the settings
are those of `scripts/stage-chat.mjs`, without `signIn`.

`Cargo.lock` here has every crate of the phone apps, and RustSec audits it. The staging
puts it in place, and `node scripts/package-crates.mjs .nsh/phone phone/Cargo.lock` after
`nsh package` fails when the build took another one. How to refresh such a file is in
[packaging/nsh](../packaging/nsh/README.md); `nsh-oauth2` is not compared, as NSH installs
it beside the workspace, in the version of `nsh.json`.

The app's id is `com.phala.app`, here in `nsh.json` only. The staged test build
adds `.test`, so that it never takes the real app's place.

## What works, and where it was tested

A feature is done when both phones have it. "Emulator" is Android 14 and
"simulator" iPhone 17 with iOS 26.2, in the *Phone host* and *Phone iOS*
workflows. Nothing was tested on a real phone yet.

| Feature | Android emulator | iPhone simulator | Real phone |
| --- | --- | --- | --- |
| Starts, light and dark, large text, on its side | yes | yes | no |
| Keyboard: the message and Send stay in sight | yes | yes | no |
| Sample chat, reply, list, menu, bin and undo, back by the system's gesture | yes | yes | no |
| Sign-in and sign-out in the sample app | yes | yes | no |
| Draft and sign-in survive a restart, sealed; gone after a new install | yes | yes | no |
| Sealed samples and the encrypted channel, against the mock service | yes | yes | no |
| A reply goes on after the app was away or was killed | yes | yes | no |
| Export by the share sheet | yes | yes | no |
| Preview of a page, a drawing and a diagram, without scripts | yes | open | no |
| Share text, links and files into Phala | yes, handed over readable by the system | yes, sealed | no |
| Picture from the photo library, photo from the camera | yes | picture yes, no camera in a simulator | no |
| PDF and Office files | yes | yes | no |
| Dictation: recording and its permission, with sample text | yes | yes | no |
| Writing down speech on the phone itself | not offered | needs iOS 26 and a real iPhone | no |
| Reading a reply aloud | not offered: no engine is proven to stay on the phone | yes, and on a Mac | no |
| App lock, and nothing in the app switcher | yes | yes; turning it off again open | no |
| Notification that opens its chat, by the app itself | yes | yes | no |
| Copying the recovery code; that the clipboard history leaves it out is not shown | yes | yes | no |

## What the simulator cannot show

| Needs a real iPhone | Why |
| --- | --- |
| Keys stay locked after a restart until the first unlock | The simulator's keychain has no hardware behind it and no passcode |
| Passkey that opens the chats | The site must name the app with its team, and the app must be signed with that domain |
| Notifications sent by the service | Apple's push needs a signed app and a key |
| Haptics, the camera, speed and memory | There is no such hardware |
| Reading aloud with silent mode, headphones, a call and a locked screen; how it sounds | The simulator has no such switch, calls or lock |
| Writing down speech on the device itself, also on a Mac | It says that it cannot, in the simulator and on the virtual Macs of the workflows |
| Face ID with a real face, and what the passcode screen shows | The simulator only pretends a match |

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
