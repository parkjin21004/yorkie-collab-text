import HomeLobby from '@/app/_components/home-lobby';
import { resolveAppLimits } from '@/lib/limits';

export const dynamic = 'force-dynamic';

export default function HomePage() {
  const apiKey = (
    process.env.YORKIE_API_KEY ||
    process.env.NEXT_PUBLIC_YORKIE_API_KEY ||
    ''
  ).trim();
  const rpcAddr = (
    process.env.YORKIE_RPC_ADDR ||
    process.env.NEXT_PUBLIC_YORKIE_RPC_ADDR ||
    'https://api.yorkie.dev'
  ).trim();
  const { maxDocCount, maxDocLength } = resolveAppLimits();

  return (
    <HomeLobby
      apiKey={apiKey}
      rpcAddr={rpcAddr}
      maxDocCount={maxDocCount}
      maxDocLength={maxDocLength}
    />
  );
}
