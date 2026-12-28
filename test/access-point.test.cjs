const assert = require("node:assert/strict");
const { test } = require("node:test");
const { AsusAccessPoint } = require("../lib/classes/asus-access-point");

test("access point background authentication rejection does not go unhandled", async () => {
    let unhandled;
    const onUnhandledRejection = (reason) => {
        unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
        const ax = {
            request: async () => {
                throw new Error("mesh node unreachable");
            }
        };
        new AsusAccessPoint(ax, "http://mesh.test", "fixture-mac", "admin", "pw", {});
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(unhandled, undefined);
    } finally {
        process.off("unhandledRejection", onUnhandledRejection);
    }
});
