// The chat with the import of the old RedPill chats switched on, for tests.
import { offered } from "../engine/trial";

offered.oldChats = true;
void import("./Bare");
