const executablePath = process.env.TRACEPACK_TEST_BROWSER_PATH;

export const browserOptions = executablePath ? { executablePath } : {};
export const extensionOptions = executablePath ? browserOptions : { channel: 'chromium' };
