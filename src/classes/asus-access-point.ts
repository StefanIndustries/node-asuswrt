import { AxiosInstance } from "axios";
import { AsusClient } from "./asus-client";
import { Device } from "../models/responses/get-cfg-clientlist";

export class AsusAccessPoint extends AsusClient {
    constructor(ax: AxiosInstance, ip: string, mac: string, username: string, password: string, deviceInfo: Device) {
        super(ax, ip, mac, username, password, deviceInfo);
        // Best-effort background authentication must not create an unhandled rejection
        // when the connection is disposed or a mesh node is temporarily unreachable.
        // Subsequent requests re-authenticate through the axios response interceptor.
        void super.authenticate().catch(() => {
        });
    }
}