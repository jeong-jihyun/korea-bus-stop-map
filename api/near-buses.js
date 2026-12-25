// Vercel 서버리스 함수: 내 주변을 달리는 버스 한눈에 (실시간)
const { handleNearBuses } = require('../lib/core');

module.exports = async (req, res) => {
  const [code, body] = await handleNearBuses(req.query || {});
  if (code === 200 && !body.demo) res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=30');
  res.status(code).json(body);
};
