/**
 * Auto-UTM Manager (MCC)
 * Встановлює шаблон відстеження в активних кампаніях та sitelinks акаунтів
 * з міткою Auto-UTM і очищає його в групах, оголошеннях та ключових словах.
 */

var LABEL_NAME = 'Auto-UTM';
var BATCH_SIZE = 5000;
var ERROR_LOG_LIMIT = 20;
var SITELINK_CAMPAIGN_NAME = 'sitelinks';

function main() {
  var labels = AdsManagerApp.accountLabels()
      .withCondition("label.name = '" + LABEL_NAME + "'")
      .get();
  if (!labels.hasNext()) {
    Logger.log('Мітку "' + LABEL_NAME + '" не знайдено.');
    return;
  }

  var mccId = AdsApp.currentAccount().getCustomerId().replace(/-/g, '');
  var labelResource = 'customers/' + mccId + '/labels/' + labels.next().getId();
  var selector = AdsManagerApp.accounts().withCondition(
      "customer_client.applied_labels CONTAINS ANY ('" + labelResource + "')");

  var total = selector.get().totalNumEntities();
  if (total === 0) {
    Logger.log('Немає акаунтів з міткою "' + LABEL_NAME + '".');
    return;
  }
  if (total > 50) {
    Logger.log('УВАГА: акаунтів ' + total + ', буде оброблено лише 50.');
  }

  selector.withLimit(50).executeInParallel('processAccount', 'report');
}

function processAccount() {
  var operations = [].concat(
      buildOperations(
          'SELECT campaign.resource_name, campaign.name, campaign.tracking_url_template ' +
          'FROM campaign ' +
          "WHERE campaign.status = 'ENABLED'",
          'campaignOperation',
          function (row) { return row.campaign; },
          function (row) { return buildTemplate(row.campaign.name); }),
      // Нижчі рівні очищаємо, щоб вони не перекривали шаблон кампанії
      buildOperations(
          'SELECT campaign.name, ad_group.resource_name, ad_group.tracking_url_template ' +
          'FROM ad_group ' +
          "WHERE campaign.status = 'ENABLED' AND ad_group.status = 'ENABLED'",
          'adGroupOperation',
          function (row) { return row.adGroup; },
          noTemplate),
      buildOperations(
          'SELECT campaign.name, ad_group_ad.ad.resource_name, ad_group_ad.ad.tracking_url_template, ' +
          'campaign.status, ad_group.status, ad_group_ad.status ' +
          'FROM ad_group_ad ' +
          "WHERE campaign.status = 'ENABLED' AND ad_group.status = 'ENABLED' " +
          "AND ad_group_ad.status = 'ENABLED'",
          'adOperation',
          function (row) { return row.adGroupAd.ad; },
          noTemplate),
      buildOperations(
          'SELECT campaign.name, ad_group_criterion.resource_name, ad_group_criterion.tracking_url_template ' +
          'FROM ad_group_criterion ' +
          "WHERE campaign.status = 'ENABLED' AND ad_group.status = 'ENABLED' " +
          "AND ad_group_criterion.status = 'ENABLED' " +
          "AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE",
          'adGroupCriterionOperation',
          function (row) { return row.adGroupCriterion; },
          noTemplate),
      buildSitelinkOperations());

  var updated = 0;
  var errors = [];
  for (var i = 0; i < operations.length; i += BATCH_SIZE) {
    var batch = operations.slice(i, i + BATCH_SIZE);
    var results = AdsApp.mutateAll(batch, {partialFailure: true});
    for (var j = 0; j < results.length; j++) {
      if (results[j].isSuccessful()) {
        updated++;
      } else if (errors.length < ERROR_LOG_LIMIT) {
        var operation = batch[j][Object.keys(batch[j])[0]];
        errors.push(operation.update.resourceName + ': ' +
            results[j].getErrorMessages().join('; '));
      }
    }
  }

  return JSON.stringify({
    total: operations.length,
    updated: updated,
    errors: errors
  });
}

function noTemplate() {
  return '';
}

// Формує операції лише для об'єктів, де шаблон відрізняється від потрібного
function buildOperations(query, operationType, getEntity, getTemplate) {
  var operations = [];
  var rows = AdsApp.search(query);
  while (rows.hasNext()) {
    var row = rows.next();
    var entity = getEntity(row);
    var template = getTemplate(row);
    if ((entity.trackingUrlTemplate || '') === template) continue;

    var operation = {};
    operation[operationType] = {
      update: {
        resourceName: entity.resourceName,
        trackingUrlTemplate: template
      },
      updateMask: 'tracking_url_template'
    };
    operations.push(operation);
  }
  return operations;
}

// Sitelinks спільні для кількох рівнів, тому замість назви кампанії — стале значення
function buildSitelinkOperations() {
  var queries = [
    'SELECT asset.resource_name, asset.tracking_url_template, asset.source, ' +
    'campaign.status, campaign_asset.status, campaign_asset.field_type ' +
    'FROM campaign_asset ' +
    "WHERE campaign.status = 'ENABLED' AND campaign_asset.status = 'ENABLED' " +
    "AND campaign_asset.field_type = 'SITELINK'",
    'SELECT asset.resource_name, asset.tracking_url_template, asset.source, ' +
    'campaign.status, ad_group.status, ad_group_asset.status, ad_group_asset.field_type ' +
    'FROM ad_group_asset ' +
    "WHERE campaign.status = 'ENABLED' AND ad_group.status = 'ENABLED' " +
    "AND ad_group_asset.status = 'ENABLED' AND ad_group_asset.field_type = 'SITELINK'",
    'SELECT asset.resource_name, asset.tracking_url_template, asset.source, ' +
    'customer_asset.status, customer_asset.field_type ' +
    'FROM customer_asset ' +
    "WHERE customer_asset.status = 'ENABLED' AND customer_asset.field_type = 'SITELINK'"
  ];
  var template = buildTemplate(SITELINK_CAMPAIGN_NAME);
  var seen = {};
  var operations = [];
  queries.forEach(function (query) {
    // автоматично створені об'єкти API не дозволяє редагувати
    var rows = AdsApp.search(query + " AND asset.source != 'AUTOMATICALLY_CREATED'");
    while (rows.hasNext()) {
      var asset = rows.next().asset;
      if (seen[asset.resourceName] || asset.trackingUrlTemplate === template) continue;
      seen[asset.resourceName] = true;
      operations.push({
        assetOperation: {
          update: {
            resourceName: asset.resourceName,
            trackingUrlTemplate: template
          },
          updateMask: 'tracking_url_template'
        }
      });
    }
  });
  return operations;
}

function buildTemplate(campaignName) {
  return '{lpurl}?utm_source=google&utm_medium=cpc' +
      '&utm_campaign=' + slugify(campaignName) +
      '&utm_term={keyword}&utm_content={creative}&utm_adgroup={adgroupid}';
}

// Транслітерація (КМУ №55 + російські літери), нижній регістр, решта символів -> _
function slugify(name) {
  var map = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'h', 'ґ': 'g', 'д': 'd', 'е': 'e',
    'є': 'ie', 'ж': 'zh', 'з': 'z', 'и': 'y', 'і': 'i', 'ї': 'i', 'й': 'i',
    'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
    'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch',
    'ш': 'sh', 'щ': 'shch', 'ь': '', 'ю': 'iu', 'я': 'ia',
    'ё': 'e', 'ъ': '', 'ы': 'y', 'э': 'e'
  };
  var wordStart = {'є': 'ye', 'ї': 'yi', 'й': 'y', 'ю': 'yu', 'я': 'ya'};

  var text = name.toLowerCase()
      // апострофи всередині слова не транслітеруються
      .replace(/([а-яёєіїґ])['’ʼ`](?=[а-яёєіїґ])/g, '$1')
      .replace(/зг/g, 'zgh');

  var result = '';
  for (var i = 0; i < text.length; i++) {
    var char = text.charAt(i);
    var isStart = i === 0 || !/[a-zа-яёєіїґ]/.test(text.charAt(i - 1));
    if (isStart && wordStart.hasOwnProperty(char)) {
      result += wordStart[char];
    } else if (map.hasOwnProperty(char)) {
      result += map[char];
    } else {
      result += /[a-z0-9]/.test(char) ? char : '_';
    }
  }
  return result.replace(/_+/g, '_');
}

function report(results) {
  for (var i = 0; i < results.length; i++) {
    var prefix = results[i].getCustomerId() + ': ';
    if (results[i].getStatus() !== 'OK') {
      Logger.log(prefix + results[i].getStatus() + ' ' + results[i].getError());
      continue;
    }
    var value = results[i].getReturnValue();
    if (!value) {
      Logger.log(prefix + 'порожня відповідь. ' + (results[i].getError() || ''));
      continue;
    }
    var data = JSON.parse(value);
    Logger.log(prefix + 'оновлено ' + data.updated + ' з ' + data.total);
    for (var j = 0; j < data.errors.length; j++) {
      Logger.log('  ' + data.errors[j]);
    }
  }
}
