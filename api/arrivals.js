// Vercel 서버리스 함수: /api/arrivals (정류장 번호로 도착정보)
const { handleArrivals } = require('../lib/core');

module.exports = async (req, res) => {
  const [code, body] = await handleArrivals(req.query || {});
  if (code === 200 && !body.error) res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=20');
  res.status(code).json(body);
};
