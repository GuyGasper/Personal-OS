export type Shoe = { id: string; name: string; miles: number };
export type ShoeData = {
  shoes: Shoe[];
  updatedAt: string | null;
  status: 'ready' | 'not_synced' | 'profile_access_required' | 'authorization_required' | 'unavailable';
};

export async function loadShoes(signal: AbortSignal): Promise<ShoeData> {
  const response = await fetch('/api/running/shoes', { signal, cache: 'no-store', headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('Your shoes could not be loaded. Please try again.');
  const value: unknown = await response.json();
  const invalid = () => new Error('The shoe data response was not recognized.');
  if (!value || typeof value !== 'object') throw invalid();
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.shoes) || data.shoes.length > 1000
    || !['ready', 'not_synced', 'profile_access_required', 'authorization_required', 'unavailable'].includes(String(data.status))
    || (data.updatedAt !== null && (typeof data.updatedAt !== 'string' || !Number.isFinite(Date.parse(data.updatedAt))))) throw invalid();
  const ids = new Set<string>();
  const shoes = data.shoes.map((value: unknown): Shoe => {
    if (!value || typeof value !== 'object') throw invalid();
    const shoe = value as Record<string, unknown>;
    if (typeof shoe.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(shoe.id) || ids.has(shoe.id)
      || typeof shoe.name !== 'string' || !shoe.name.trim() || typeof shoe.distanceMeters !== 'number'
      || !Number.isFinite(shoe.distanceMeters) || shoe.distanceMeters < 0) throw invalid();
    ids.add(shoe.id);
    return { id: shoe.id, name: shoe.name, miles: shoe.distanceMeters / 1609.344 };
  });
  return { shoes, updatedAt: data.updatedAt as string | null, status: data.status as ShoeData['status'] };
}
