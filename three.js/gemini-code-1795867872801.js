const { transformString } = object3DTo3mfTransform(selectedModelGroup, {
  convertYUpToZUp: false, // Set to false if your viewport already uses Z-up!
  groundToBed: true,
});

// Write directly onto <item objectid="..." transform="..." /> in 3D/3dmodel.model
buildItemElement.setAttribute('transform', transformString);