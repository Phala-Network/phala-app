// The app for iPhone and Android.
import { PdfReader } from "pdf-reader";
import { pdfReader } from "../documents/pdf-native";
import { start } from "./start";

await start({ readPdf: pdfReader((file, room) => PdfReader.read(file, room)) });
