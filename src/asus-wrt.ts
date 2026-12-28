import axios, { AxiosInstance } from "axios";
import { AsusOptions } from "./asus-options";
import { AsusRouter } from "./classes/asus-router";
import { AsusAccessPoint } from "./classes/asus-access-point";
import { AsusClient } from "./classes/asus-client";
import { Device, getCfgClientList } from "./models/responses/get-cfg-clientlist";
import { ClientEntry, ClientList } from "./models/responses/client-list";
import { AppGetPayloads } from "./models/requests/app-get-payloads";
import * as https from "node:https";
import { AsusConnectedDevice, ConnectionMethod } from "./models/asus-connected-device";
import {userAgent} from "./constants";
export { AsusLoginError } from "./classes/asus-login-error";

export class AsusWrt {
    public asusRouter: AsusRouter | undefined = undefined;
    public asusAccessPoints: AsusAccessPoint[] = [];
    public allClients: AsusClient[] = [];
    private readonly ax: AxiosInstance;
    private abortController = new AbortController();
    private mainClient: AsusClient | undefined = undefined;

    constructor(private options: AsusOptions) {
        this.ax = axios.create({
            baseURL: options.baseURL,
            signal: this.abortController.signal,
            headers: {
                'User-Agent': userAgent
            },
            httpsAgent: new https.Agent({
                rejectUnauthorized: !options.isSelfSignedCertificate,
            }),
        });

        this.ax.interceptors.response.use(async (response) => {
            const config = response.config as typeof response.config & { asusAuthRetried?: boolean };
            if (config.url === '/login.cgi' || config.asusAuthRetried
                || !response.data || typeof response.data !== 'object' || !response.data.error_status) {
                return response;
            }
            // Re-authenticate and retry once. Without a matching client (or when the retry is
            // rejected again) hand the response back instead of re-requesting it forever.
            const client = this.findClientByUrl(config.baseURL);
            if (!client) {
                return response;
            }
            await client.authenticate();
            config.asusAuthRetried = true;
            delete config.headers['Cookie'];
            config.headers['Cookie'] = `asus_token=${client.asusToken}`;
            return this.ax.request(config);
        });
    }

    /** Finds the client a request was sent to; compares origins so "http://host:80" matches "http://host". */
    private findClientByUrl(url: string | undefined): AsusClient | undefined {
        const origin = (value: string | undefined) => {
            try {
                return new URL(value ?? '').origin;
            } catch {
                return value;
            }
        };
        const target = origin(url ?? this.options.baseURL);
        return this.allClients.find((client) => origin(client.url) === target)
            ?? (this.mainClient && origin(this.mainClient.url) === target ? this.mainClient : undefined);
    }

    /**
     * Discover and authenticate clients, then retrieve and process the list of clients from the main client.
     *
     * @return {Promise<AsusClient[]>} A promise that resolves to a list of AsusClient instances.
     */
    public async discoverClients(): Promise<AsusClient[]> {
        this.mainClient = new AsusClient(this.ax, this.options.baseURL, '', this.options.username, this.options.password);
        await this.mainClient.authenticate();
        this.allClients = [];
        this.asusRouter = undefined;
        return await this.mainClient.appGet<getCfgClientList, AsusClient[]>(AppGetPayloads.CfgClientList, (response) => {
            response.get_cfg_clientlist.forEach((client) => {
                let formattedUrl = this.options.baseURL!.includes('https://') ? `https://${client.ip}` : this.options.baseURL!.includes('http://') ? `http://${client.ip}` : client.ip;

                const urlObj = new URL(this.options.baseURL!);
                const portNumber = urlObj.port;
                if (portNumber) {
                    formattedUrl += `:${portNumber}`;
                }
                
                if (client.config.backhalctrl) {
                    const accessPoint = this.createAccessPoint(formattedUrl, client);
                    this.asusAccessPoints.push(accessPoint);
                    this.allClients.push(accessPoint);
                } else {
                    this.asusRouter = this.createRouter(formattedUrl, client);
                    this.allClients.push(this.asusRouter);
                }
            });
            return this.allClients;
        });
    }

    /**
     * Updates the connected devices for all clients. This method retrieves data
     * using the main client, attempts to map wired and wifi clients (both 2G and 5G),
     * and updates the `connectedDevices` property for each client.
     *
     * @return {Promise<any>} A promise that resolves when the connected devices have been updated.
     */
    public async updateConnectedDevices(): Promise<void> {
        await this.mainClient!.appGet<ClientList, void>(AppGetPayloads.ClientList, (response) => {
            const allConnectedClients = response.get_clientlist;
            this.allClients.forEach((client) => {
                client.connectedDevices = [];
                Object.keys(allConnectedClients).forEach((macAddress) => {
                    if (macAddress === 'macList') {
                        return;
                    }

                    const clientEntry = allConnectedClients[macAddress];

                    if(!this.validateAsusClient(clientEntry)) {
                        return;
                    }

                    if (clientEntry.isOnline === '0') {
                        return;
                    }

                    if (clientEntry.isASUS === '1') {
                        return;
                    }

                    if(clientEntry.amesh_papMac !== client.mac) {
                        return;
                    }
                    
                    let connectionType: ConnectionMethod;
                    switch (parseInt(clientEntry.isWL)) {
                        case 0: connectionType = 'wired'; break;
                        case 1: connectionType = '2g'; break;
                        case 2: connectionType = '5g'; break;
                        case 3:
                        case 4:
                        case 5:
                        case 6:
                        case 7:
                            connectionType = '6g'; break;
                        default: connectionType = 'wired';
                    }
                    client.connectedDevices.push(this.mapClientToAsusClient(clientEntry, connectionType));
                });
            });
        });
    }

    /**
     * Re-fetches the cfg client list and refreshes `deviceInfo` on the already discovered clients
     * (matched by MAC), so values like `fwver` / `newfwver` stay current without re-creating clients.
     *
     * @return {Promise<void>} A promise that resolves when the device info has been refreshed.
     */
    public async updateDeviceInfo(): Promise<void> {
        await this.mainClient!.appGet<getCfgClientList, void>(AppGetPayloads.CfgClientList, (response) => {
            response.get_cfg_clientlist.forEach((deviceInfo) => {
                const client = this.allClients.find((c) => c.mac === deviceInfo.mac);
                if (client) {
                    client.deviceInfo = deviceInfo;
                }
            });
        });
    }

    /**
     * Disposes the current instance by aborting ongoing operations and clearing associated properties.
     *
     * @return {void} No return value.
     */
    public dispose(): void {
        this.abortController.abort();
        this.asusRouter = undefined;
        this.asusAccessPoints = [];
        this.allClients = [];
        this.mainClient = undefined;
    }

    private mapClientToAsusClient(clientEntry: ClientEntry, connectionType: ConnectionMethod): AsusConnectedDevice {
        return <AsusConnectedDevice>{
            connectionMethod: connectionType,
            dpiDevice: clientEntry.dpiDevice,
            ip: clientEntry.ip,
            ipMethod: clientEntry.ipMethod,
            mac: clientEntry.mac,
            name: clientEntry.name,
            nickName: clientEntry.nickName,
            online: clientEntry.isOnline && clientEntry.isOnline === '1',
            rssi: clientEntry.rssi !== "" ? parseInt(clientEntry.rssi) : 0,
            vendor: clientEntry.vendor
        }
    }
    
    private validateAsusClient(clientEntry: ClientEntry): boolean {
        if (!clientEntry) {
            return false;
        }
        const has = (key: keyof ClientEntry): boolean =>
            Object.prototype.hasOwnProperty.call(clientEntry, key);
        return has('dpiDevice') &&
            has('ip') &&
            has('ipMethod') &&
            has('mac') &&
            has('name') &&
            has('nickName') &&
            has('isOnline') &&
            has('rssi') &&
            has('vendor');
    }

    private createRouter = (url: string, deviceInfo: Device): AsusRouter => new AsusRouter(this.ax, url, deviceInfo.mac, this.options.username, this.options.password, deviceInfo);

    private createAccessPoint = (url: string, deviceInfo: Device): AsusAccessPoint => new AsusAccessPoint(this.ax, url, deviceInfo.mac, this.options.username, this.options.password, deviceInfo);
}
