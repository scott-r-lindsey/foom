import { guardStandardOutput } from "../shared/stdio-errors";
import { app } from "electron";
import { handleInstaller } from "./installer";
import { runApplication } from "./wiring/application";

guardStandardOutput(process.stdout, process.stderr);

if (!handleInstaller(app)) runApplication();
