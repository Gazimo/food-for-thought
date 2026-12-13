import sharp from "sharp";

export type TileSet = { index: number; regular: Buffer; blurred: Buffer }[];

/**
 * Cut a dish image into the 3x2 grid used by the game (regular + blurred per tile).
 * Matches the client grid: 3 cols x 2 rows on a 3:2 image.
 */
export async function buildTiles(imageBuffer: Buffer): Promise<TileSet> {
  const image = sharp(imageBuffer);
  const metadata = await image.metadata();
  if (!metadata.width || !metadata.height) {
    throw new Error("Invalid image metadata");
  }

  const targetAspectRatio = 3 / 2;
  const currentAspectRatio = metadata.width / metadata.height;
  const aspectMatches = Math.abs(currentAspectRatio - targetAspectRatio) < 0.01;

  let resizeWidth: number;
  let resizeHeight: number;
  let base: sharp.Sharp;

  if (aspectMatches) {
    resizeWidth = metadata.width;
    resizeHeight = metadata.height;
    base = image;
  } else {
    if (currentAspectRatio > targetAspectRatio) {
      resizeHeight = metadata.height;
      resizeWidth = Math.round(resizeHeight * targetAspectRatio);
    } else {
      resizeWidth = metadata.width;
      resizeHeight = Math.round(resizeWidth / targetAspectRatio);
    }
    // Materialize the crop so extract() below works on the resized pixels
    const cropped = await image
      .resize(resizeWidth, resizeHeight, { fit: "cover", position: "center" })
      .png()
      .toBuffer();
    base = sharp(cropped);
  }

  const cols = 3;
  const rows = 2;
  const tiles: TileSet = [];

  for (let index = 0; index < cols * rows; index++) {
    const row = Math.floor(index / cols);
    const col = index % cols;
    const tileWidth = Math.floor(resizeWidth / cols);
    const tileHeight = Math.floor(resizeHeight / rows);
    const left = col * tileWidth;
    const top = row * tileHeight;
    const width = col === cols - 1 ? resizeWidth - left : tileWidth;
    const height = row === rows - 1 ? resizeHeight - top : tileHeight;

    const regular = await base
      .clone()
      .extract({ left, top, width, height })
      .jpeg({ quality: 90, mozjpeg: true })
      .toBuffer();

    const blurred = await base
      .clone()
      .extract({ left, top, width, height })
      .blur(40)
      .modulate({ brightness: 0.8, saturation: 0.6 })
      .jpeg({ quality: 40 })
      .toBuffer();

    tiles.push({ index, regular, blurred });
  }

  return tiles;
}
