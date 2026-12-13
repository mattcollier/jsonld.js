/*
 * Copyright (c) 2017 Digital Bazaar, Inc. All rights reserved.
 */
'use strict';

const _sortedKeys = require('./sortedKeys');
const {isKeyword} = require('./context');
const graphTypes = require('./graphTypes');
const types = require('./types');
const util = require('./util');
const JsonLdError = require('./JsonLdError');

// Keep short properties on the allocation-free duplicate check.
const INDEX_THRESHOLD = 16;

const api = {};
module.exports = api;

/**
 * Creates a merged JSON-LD node map (node ID => node).
 *
 * @param input the expanded JSON-LD to create a node map of.
 * @param [options] the options to use:
 *          [issuer] a jsonld.IdentifierIssuer to use to label blank nodes.
 *
 * @return the node map.
 */
api.createMergedNodeMap = (input, options) => {
  options = options || {};

  // produce a map of all subjects and name each bnode
  const issuer = options.issuer || new util.IdentifierIssuer('_:b');
  const graphs = {'@default': {}};
  api.createNodeMap(input, graphs, '@default', issuer);

  // add all non-default graphs to default graph
  return api.mergeNodeMaps(graphs);
};

/**
 * Recursively flattens the subjects in the given JSON-LD expanded input
 * into a node map.
 *
 * @param input the JSON-LD expanded input.
 * @param graphs a map of graph name to subject map.
 * @param graph the name of the current graph.
 * @param issuer the blank node identifier issuer.
 * @param name the name assigned to the current input if it is a bnode.
 * @param list the list to append to, null for none.
 */
api.createNodeMap = (input, graphs, graph, issuer, name, list) => {
  _createNodeMap(input, graph, {graphs, issuer, rdfOnly: false}, name, list);
};

// RDF conversion does not need empty entries for referenced subjects.
api.createRdfNodeMap = (input, issuer) => {
  const graphs = {'@default': {}};
  _createNodeMap(input, '@default', {graphs, issuer, rdfOnly: true});
  return graphs;
};

function _createNodeMap(input, graph, state, name, list) {
  const {graphs, issuer, rdfOnly} = state;
  // recurse through array
  if(types.isArray(input)) {
    for(const node of input) {
      _createNodeMap(node, graph, state, undefined, list);
    }
    return;
  }

  // add non-object to list
  if(!types.isObject(input)) {
    if(list) {
      list.push(input);
    }
    return;
  }

  // add values to list
  if(graphTypes.isValue(input)) {
    if('@type' in input) {
      let type = input['@type'];
      // rename @type blank node
      if(type.indexOf('_:') === 0) {
        input['@type'] = type = issuer.getId(type);
      }
    }
    if(list) {
      list.push(input);
    }
    return;
  } else if(list && graphTypes.isList(input)) {
    const _list = [];
    _createNodeMap(input['@list'], graph, state, name, _list);
    list.push({'@list': _list});
    return;
  }

  // Note: At this point, input must be a subject.

  // spec requires @type to be named first, so assign names early
  if('@type' in input) {
    const types = input['@type'];
    for(const type of types) {
      if(type.indexOf('_:') === 0) {
        issuer.getId(type);
      }
    }
  }

  // get name for subject
  if(types.isUndefined(name)) {
    name = graphTypes.isBlankNode(input) ?
      issuer.getId(input['@id']) : input['@id'];
  }

  // add subject reference to list
  if(list) {
    list.push({'@id': name});
  }

  // create new subject or merge into existing one
  const subjects = graphs[graph];
  const subject = subjects[name] = subjects[name] || {};
  subject['@id'] = name;
  const properties = _sortedKeys(input);
  for(let property of properties) {
    // skip @id
    if(property === '@id') {
      continue;
    }

    // handle reverse properties
    if(property === '@reverse') {
      const referencedNode = {'@id': name};
      const reverseMap = input['@reverse'];
      for(const reverseProperty in reverseMap) {
        const items = reverseMap[reverseProperty];
        for(const item of items) {
          let itemName = item['@id'];
          if(graphTypes.isBlankNode(item)) {
            itemName = issuer.getId(itemName);
          }
          _createNodeMap(item, graph, state, itemName);
          util.addValue(
            subjects[itemName], reverseProperty, referencedNode,
            {propertyIsArray: true, allowDuplicate: false});
        }
      }
      continue;
    }

    // recurse into graph
    if(property === '@graph') {
      // add graph subjects map entry
      if(!(name in graphs)) {
        graphs[name] = {};
      }
      _createNodeMap(input[property], name, state);
      continue;
    }

    // recurse into included
    if(property === '@included') {
      _createNodeMap(input[property], graph, state);
      continue;
    }

    // copy non-@type keywords
    if(property !== '@type' && isKeyword(property)) {
      if(property === '@index' && property in subject &&
        (input[property] !== subject[property] ||
        input[property]['@id'] !== subject[property]['@id'])) {
        throw new JsonLdError(
          'Invalid JSON-LD syntax; conflicting @index property detected.',
          'jsonld.SyntaxError',
          {code: 'conflicting indexes', subject});
      }
      subject[property] = input[property];
      continue;
    }

    // iterate over objects
    const objects = input[property];

    // if property is a bnode, assign it a new id
    if(property.indexOf('_:') === 0) {
      property = issuer.getId(property);
    }

    // ensure property is added for empty arrays
    if(objects.length === 0) {
      util.addValue(subject, property, [], {propertyIsArray: true});
      continue;
    }
    // Avoid a linear duplicate scan per value on large properties.
    const index = objects.length >= INDEX_THRESHOLD && property !== '@type' ?
      {seen: new Map(), count: 0} : null;
    for(let o of objects) {
      if(property === '@type') {
        // rename @type blank nodes
        o = (o.indexOf('_:') === 0) ? issuer.getId(o) : o;
        if(typeof o === 'string') {
          _addNodeValue(subject, property, o, null);
          continue;
        }
      }

      // Value objects need no subject checks or recursive processing.
      if(graphTypes.isValue(o)) {
        _addNodeValue(subject, property, o, index, o['@value']);
        continue;
      }

      // handle embedded subject or subject reference
      const reference = graphTypes.isSubjectReference(o);
      if(reference || graphTypes.isSubject(o)) {
        // skip null @id
        if('@id' in o && !o['@id']) {
          continue;
        }

        // relabel blank node @id
        const id = graphTypes.isBlankNode(o) ?
          issuer.getId(o['@id']) : o['@id'];

        // add reference and recurse
        _addNodeValue(subject, property, {'@id': id}, index, id);
        // A bare reference has no outgoing quads. A later definition
        // will still create the subject, using the same issued identifier.
        if(!rdfOnly || !reference) {
          _createNodeMap(o, graph, state, id);
        }
      } else if(graphTypes.isList(o)) {
        // handle @list
        const _list = [];
        _createNodeMap(o['@list'], graph, state, name, _list);
        o = {'@list': _list};
        util.addValue(
          subject, property, o,
          {propertyIsArray: true, allowDuplicate: false});
      } else {
        // handle @value
        _createNodeMap(o, graph, state, name);
        util.addValue(
          subject, property, o, {propertyIsArray: true, allowDuplicate: false});
      }
    }
  }
}

// Index by literal or identifier, then use the normal equality rules for
// collisions (including equal literals with different languages or types).
function _addNodeValue(subject, property, value, index, key) {
  const values = subject[property];
  if(values === undefined) {
    subject[property] = [value];
    return;
  }
  if(!index || !types.isArray(values)) {
    util.addValue(subject, property, value,
      {propertyIsArray: true, allowDuplicate: false});
    return;
  }

  // Include values from earlier nodes and recursive visits to this subject.
  while(index.count < values.length) {
    const item = values[index.count++];
    const itemKey = _valueKey(item);
    const bucket = index.seen.get(itemKey);
    // Most keys are unique. Allocate a bucket only for collisions.
    if(!bucket) {
      index.seen.set(itemKey, item);
    } else if(types.isArray(bucket)) {
      bucket.push(item);
    } else {
      index.seen.set(itemKey, [bucket, item]);
    }
  }

  const existing = index.seen.get(key);
  if(types.isArray(existing)) {
    for(const item of existing) {
      if(_matches(value, item)) {
        return;
      }
    }
  } else if(existing && _matches(value, existing)) {
    return;
  }
  values.push(value);
}

function _matches(value, item) {
  return value === item ||
    (typeof item === 'object' && graphTypes.compareNodeObjects(value, item));
}

function _valueKey(item) {
  return graphTypes.isValue(item) ? item['@value'] : item['@id'];
}

/**
 * Merge separate named graphs into a single merged graph including
 * all nodes from the default graph and named graphs.
 *
 * @param graphs a map of graph name to subject map.
 *
 * @return the merged graph map.
 */
api.mergeNodeMapGraphs = graphs => {
  const merged = {};
  for(const name of _sortedKeys(graphs)) {
    for(const id of _sortedKeys(graphs[name])) {
      const node = graphs[name][id];
      if(!(id in merged)) {
        merged[id] = {'@id': id};
      }
      const mergedNode = merged[id];

      for(const property of _sortedKeys(node)) {
        if(isKeyword(property) && property !== '@type') {
          // copy keywords
          mergedNode[property] = util.clone(node[property]);
        } else {
          // merge objects
          for(const value of node[property]) {
            util.addValue(
              mergedNode, property, util.clone(value),
              {propertyIsArray: true, allowDuplicate: false});
          }
        }
      }
    }
  }

  return merged;
};

api.mergeNodeMaps = graphs => {
  // add all non-default graphs to default graph
  const defaultGraph = graphs['@default'];
  const graphNames = _sortedKeys(graphs);
  for(const graphName of graphNames) {
    if(graphName === '@default') {
      continue;
    }
    const nodeMap = graphs[graphName];
    let subject = defaultGraph[graphName];
    if(!subject) {
      defaultGraph[graphName] = subject = {
        '@id': graphName,
        '@graph': []
      };
    } else if(!('@graph' in subject)) {
      subject['@graph'] = [];
    }
    const graph = subject['@graph'];
    for(const id of _sortedKeys(nodeMap)) {
      const node = nodeMap[id];
      // only add full subjects
      if(!graphTypes.isSubjectReference(node)) {
        graph.push(node);
      }
    }
  }
  return defaultGraph;
};
