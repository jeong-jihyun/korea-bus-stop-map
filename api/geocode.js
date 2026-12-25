// Vercel 서버리스 함수: 주소 -> 좌표 (OpenStreetMap Nominatim)
const { handleGeocode } = require('../lib/core');

module.exports = async (req, res) => {
  const [code, body] = await handleGeocode(req.query || {});
  if (code === 200) res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=86400');
  res.status(code).json(body);
};
