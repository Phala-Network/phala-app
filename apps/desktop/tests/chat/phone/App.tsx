// The phone app as it is, with the stand-ins that `drive.mjs` runs.
import { PhoneProbe } from "phone-host";
import { startWithService } from "./src/phone/service";

await startWithService(JSON.parse(await PhoneProbe.standIns("127.0.0.1:8790")));
