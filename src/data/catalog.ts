import { getCollection, type CollectionEntry } from 'astro:content';

export type Ebook = CollectionEntry<'ebooks'>;

// En desarrollo se muestran los borradores (con aviso); en el build, nunca.
export async function getEbooks(): Promise<Ebook[]> {
  const all = await getCollection('ebooks', ({ data }) => import.meta.env.DEV || !data.draft);
  return all.sort((a, b) => a.data.order - b.data.order);
}

// ¿Hay al menos un e-book publicado? Mientras no, la web los anuncia como "muy pronto":
// sin enlaces a "ver los e-books", sin el tutorial de compra y con /digital fuera del sitemap.
export async function hasEbooks(): Promise<boolean> {
  return (await getEbooks()).some((e) => !e.data.draft);
}

export async function getDrinks() {
  const all = await getCollection('bebidas');
  return all.sort((a, b) => a.data.order - b.data.order);
}
