/** A stand-in for a Viewdat app: the CLI only needs `sectionsManifest()`. */
const manifest = (name: string) => ({ sectionsManifest: () => ({ sections: [name] }) });

export default manifest("default");
export const other = manifest("other");
