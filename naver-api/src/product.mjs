export function mapProduct(p) {
  if (p.nvMid == null || !['string', 'number'].includes(typeof p.nvMid) || String(p.nvMid).trim() === '') {
    throw new Error('MISSING_PRODUCT_ID');
  }
  if (typeof p.nvMid === 'number' && !Number.isSafeInteger(p.nvMid)) throw new Error('UNSAFE_PRODUCT_ID');
  const price = p.discountedSalePrice ?? p.salePrice;
  return Object.fromEntries(Object.entries({
    id: String(p.nvMid),
    productName: p.productName,
    productTitle: p.productName,
    lowPrice: price,
    price: price == null ? undefined : String(price),
    imageUrl: p.images?.[0]?.imageUrl,
    mallName: p.mallName,
    mallId: p.mallId,
    mallNo: p.mallSeq,
    mallProductId: p.channelProductId,
    originalMallProductId: p.originalMallProductId,
    mallProductUrl: p.productUrl?.pcUrl,
    mallProdMblUrl: p.productUrl?.mobileUrl,
    mallPcUrl: p.mallUrl?.pcUrl,
    reviewCount: p.totalReviewCount,
    scoreInfo: p.averageReviewScore,
    dlvryFee: p.productDeliveryInfo?.baseFee == null ? undefined : String(p.productDeliveryInfo.baseFee),
    category1Id: p.lCatId,
    category2Id: p.mCatId,
    category3Id: p.sCatId,
    category4Id: p.ssCatId,
    isBrandStore: p.isBrandStore,
    isIndividualSeller: p.isIndividualSeller,
  }).filter(([, value]) => value !== undefined));
}
