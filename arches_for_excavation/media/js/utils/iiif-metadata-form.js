define(['knockout', 'services/iiif-addition-api'], function(ko, api) {
  'use strict';
  var fields = ['type', 'author', 'date', 'license', 'description', 'comment', 'source', 'additional_metadata'];

  function MetadataForm(baseUrl, disabled) {
    var self = this;
    self.disabled = disabled;
    self.loading = ko.observable(true);
    self.error = ko.observable('');
    self.ready = ko.observable(false);
    self.types = ko.observableArray([]);
    fields.forEach(function(key) {
      self[key] = key === 'type' ? ko.observableArray([]) : ko.observable('');
    });
    self.toJSON = function() {
      var values = {};
      fields.forEach(function(key) { values[key] = ko.unwrap(self[key]); });
      return values;
    };
    self.load = function() {
      self.loading(true);
      self.error('');
      return api.getUploadConfig(baseUrl).then(function(config) {
        if (!config.available) throw new Error('The iiif_metadata branch must be attached and published.');
        self.types(config.types || []);
        self.ready(true);
      }).catch(function(error) {
        self.ready(false);
        self.error(error.message || 'Could not load metadata fields.');
      }).finally(function() { self.loading(false); });
    };
    self.load();
  }
  return MetadataForm;
});
