/**
 * @copyright Thomas Foster
 *
 * Where a typed leaf's type sits in the tree `OntologyTree` derives.
 *
 * @since 0.5.0
 */

/**
 * A type's level: `OntologyTree.make`'s `leaves` names it, else its own name.
 *
 * @since 0.5.0
 */
export const levelOf = (type: string, leaves: Readonly<Record<string, string>> = {}): string =>
  leaves[type] ?? type;
