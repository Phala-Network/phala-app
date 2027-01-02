// Every Lucide icon the app draws, in one registry: the renderer's pages, its
// Settings and the sidebar. Exported from `lucide-react` (`renderToStaticMarkup`)
// and tinted by `Icon`, so their stroke color does not matter. License: `./icons/LICENSE`.
import { Image, platform } from "nsh";
import phala from "../assets/service-phala.svg";
import arrowDown from "./icons/arrow-down.svg";
import archive from "./icons/archive.svg";
import archiveRestore from "./icons/archive-restore.svg";
import arrowUp from "./icons/arrow-up.svg";
import audioLines from "./icons/audio-lines.svg";
import ban from "./icons/ban.svg";
import bot from "./icons/bot.svg";
import boxes from "./icons/boxes.svg";
import brain from "./icons/brain.svg";
import calendarRange from "./icons/calendar-range.svg";
import camera from "./icons/camera.svg";
import chartNoAxesColumn from "./icons/chart-no-axes-column.svg";
import check from "./icons/check.svg";
import chevronDown from "./icons/chevron-down.svg";
import chevronLeft from "./icons/chevron-left.svg";
import chevronRight from "./icons/chevron-right.svg";
import chevronUp from "./icons/chevron-up.svg";
import chevronsUpDown from "./icons/chevrons-up-down.svg";
import circleStop from "./icons/circle-stop.svg";
import circleUser from "./icons/circle-user.svg";
import copy from "./icons/copy.svg";
import creditCard from "./icons/credit-card.svg";
import database from "./icons/database.svg";
import download from "./icons/download.svg";
import ellipsis from "./icons/ellipsis.svg";
import externalLink from "./icons/external-link.svg";
import eyeOff from "./icons/eye-off.svg";
import eye from "./icons/eye.svg";
import fileText from "./icons/file-text.svg";
import flaskConical from "./icons/flask-conical.svg";
import folder from "./icons/folder.svg";
import folderPlus from "./icons/folder-plus.svg";
import folderLock from "./icons/folder-lock.svg";
import globe from "./icons/globe.svg";
import globeOff from "./icons/globe-off.svg";
import history from "./icons/history.svg";
import image from "./icons/image.svg";
import info from "./icons/info.svg";
import layoutGrid from "./icons/layout-grid.svg";
import link from "./icons/link.svg";
import listChecks from "./icons/list-checks.svg";
import loaderCircle from "./icons/loader-circle.svg";
import lockOpen from "./icons/lock-open.svg";
import lock from "./icons/lock.svg";
import logOut from "./icons/log-out.svg";
import keyboard from "./icons/keyboard.svg";
import listMinus from "./icons/list-minus.svg";
import listPlus from "./icons/list-plus.svg";
import messageCircle from "./icons/message-circle.svg";
import messageCircleDashed from "./icons/message-circle-dashed.svg";
import minus from "./icons/minus.svg";
import menu from "./icons/menu.svg";
import mic from "./icons/mic.svg";
import monitor from "./icons/monitor.svg";
import moon from "./icons/moon.svg";
import network from "./icons/network.svg";
import panelLeft from "./icons/panel-left.svg";
import paperclip from "./icons/paperclip.svg";
import pencil from "./icons/pencil.svg";
import pinOff from "./icons/pin-off.svg";
import pin from "./icons/pin.svg";
import plus from "./icons/plus.svg";
import refreshCw from "./icons/refresh-cw.svg";
import rotateCw from "./icons/rotate-cw.svg";
import scanSearch from "./icons/scan-search.svg";
import search from "./icons/search.svg";
import settings from "./icons/settings.svg";
import shieldCheck from "./icons/shield-check.svg";
import shieldX from "./icons/shield-x.svg";
import shield from "./icons/shield.svg";
import split from "./icons/split.svg";
import squarePen from "./icons/square-pen.svg";
import stop from "./icons/stop.svg";
import sun from "./icons/sun.svg";
import textQuote from "./icons/text-quote.svg";
import trash from "./icons/trash-2.svg";
import triangleAlert from "./icons/triangle-alert.svg";
import type from "./icons/type.svg";
import upload from "./icons/upload.svg";
import users from "./icons/users.svg";
import wifiOff from "./icons/wifi-off.svg";
import volume from "./icons/volume-2.svg";
import wallet from "./icons/wallet.svg";
import x from "./icons/x.svg";

export const icons = {
  arrowDown,
  archive,
  archiveRestore,
  arrowUp,
  audioLines,
  ban,
  bot,
  boxes,
  brain,
  calendarRange,
  camera,
  chartNoAxesColumn,
  check,
  chevronDown,
  chevronLeft,
  chevronRight,
  chevronUp,
  chevronsUpDown,
  circleStop,
  circleUser,
  copy,
  creditCard,
  database,
  download,
  ellipsis,
  externalLink,
  eye,
  eyeOff,
  fileText,
  flaskConical,
  folder,
  folderPlus,
  folderLock,
  globe,
  globeOff,
  history,
  image,
  info,
  keyboard,
  layoutGrid,
  link,
  listChecks,
  listMinus,
  listPlus,
  loaderCircle,
  lock,
  lockOpen,
  logOut,
  messageCircle,
  messageCircleDashed,
  minus,
  menu,
  mic,
  monitor,
  moon,
  network,
  panelLeft,
  paperclip,
  pencil,
  pin,
  pinOff,
  plus,
  refreshCw,
  rotateCw,
  scanSearch,
  search,
  settings,
  shield,
  shieldCheck,
  shieldX,
  split,
  squarePen,
  stop,
  sun,
  textQuote,
  trash,
  triangleAlert,
  type,
  upload,
  users,
  wifiOff,
  volume,
  wallet,
  x,
};

/** An icon of `icons`: the module an `.svg` import gives. */
export type IconSource = typeof icons.x;

/** On the web each icon is a file, downloaded when it is first shown. This gets the others and the app's own mark ahead, one by one, so that none is missing without a connection. */
export async function fetchIcons() {
  if (platform.os === "web") for (const image of [...Object.values(icons), phala]) await Image.prefetch(image).catch(() => {});
}
