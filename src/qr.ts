import QRCode from 'qrcode';

/**
 * Generates a PNG Buffer containing the QR code for Binance Agentic Wallet pairing.
 */
export async function generateQrPngBuffer(uri: string): Promise<Buffer> {
  return QRCode.toBuffer(uri, {
    type: 'png',
    width: 420,
    margin: 2,
    color: {
      dark: '#000000',
      light: '#ffffff',
    },
    errorCorrectionLevel: 'M',
  });
}
